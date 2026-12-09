import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_IDENTITY_TIMEOUT_MS, agentHealthUrl, readAgentIdentity,
  runAgentIdentity } from '../../scripts/e2e-agent-identity.mjs';

// #416: the `e2e-hold` job's credential-free live-agent read. It freezes the three
// values the qualification pair is dispatched with, and every other result fails the
// step: a 503, any other non-200, a timeout or transport failure, bad JSON, a body
// that is not the expected shape and a malformed identity. There is no fallback and
// this program dispatches nothing, so the tests assert the refusal names the
// endpoint, the observed status or cause and the remedy, and that no output is
// written for a refused read.
const agentUrl = 'https://d1pfqujqt29n11.cloudfront.net';
const healthUrl = `${agentUrl}/chat/health`;
const agentCommit = 'c'.repeat(40);
const agentImageDigest = `sha256:${'d'.repeat(64)}`;
const env = (overrides = {}) => ({ AGENT_URL: agentUrl, ...overrides });
const healthBody = (overrides = {}) => ({ status: 'ok', agent_commit: agentCommit,
  agent_image_digest: agentImageDigest, ...overrides });
const remedy = 'finish deploy-agent for this revision and re-run this deployment\'s hold job.';

// A fake fetch that records the one request and answers with the given body. An
// `Error` body is thrown, which is how a timeout or a transport failure reaches the
// reader. A string body travels verbatim, so malformed JSON is exercised as bytes.
function fakeFetcher(body, { status = 200 } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (body instanceof Error) throw body;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { status, async arrayBuffer() { return new TextEncoder().encode(text).buffer; } };
  };
  return { calls, fetcher };
}

const rejectionOf = promise => promise.then(() => undefined, error => error);

const expectRefusal = (error, ...parts) => {
  assert.ok(error instanceof Error, `the read refuses with an Error, got ${String(error)}`);
  assert.match(error.message, /^Refusing the hold: /);
  for (const part of parts) {
    assert.ok(error.message.includes(part), `"${part}" is named in: ${error.message}`);
  }
  assert.ok(error.message.endsWith(remedy), `the remedy is stated in: ${error.message}`);
};

async function withOutput(body) {
  const directory = await mkdtemp(path.join(tmpdir(), 'anywear-agent-identity-'));
  try {
    return await body(path.join(directory, 'output'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('a valid identity is read once with the two headers and freezes the three outputs', async () => {
  const { calls, fetcher } = fakeFetcher(healthBody());
  const identity = await readAgentIdentity(env(), fetcher);
  assert.deepEqual(identity, { agent_url: agentUrl, agent_commit: agentCommit,
    agent_image_digest: agentImageDigest });
  assert.equal(calls.length, 1, 'the read is one request');
  assert.equal(String(calls[0].url), healthUrl);
  assert.equal(calls[0].init.headers.Accept, 'application/json');
  assert.equal(calls[0].init.headers['Cache-Control'], 'no-cache');
  assert.deepEqual(Object.keys(calls[0].init.headers), ['Accept', 'Cache-Control'],
    'the read sends no credential of any kind');
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'the request carries the 15-second timeout signal');
  assert.equal(AGENT_IDENTITY_TIMEOUT_MS, 15_000);
  assert.equal(agentHealthUrl(agentUrl).href, healthUrl);

  await withOutput(async (output) => {
    const chunks = [];
    const { calls: entryCalls, fetcher: entryFetcher } = fakeFetcher(healthBody());
    const published = await runAgentIdentity({ env: env({ GITHUB_OUTPUT: output }),
      fetcher: entryFetcher, out: { write: chunk => chunks.push(chunk) } });
    assert.deepEqual(published, identity);
    assert.equal(entryCalls.length, 1);
    assert.equal(await readFile(output, 'utf8'), `agent_url=${agentUrl}\nagent_commit=${agentCommit}\n`
      + `agent_image_digest=${agentImageDigest}\n`, 'the step outputs are exactly the three values');
    assert.equal(chunks.length, 1, 'the step log states exactly one line');
    assert.equal(chunks[0], `Live agent identity at ${healthUrl}: agent_commit ${agentCommit},`
      + ` agent_image_digest ${agentImageDigest}.\n`);
  });
});

test('a 503 is refused naming the URL, the status and the remedy, and writes no output', async () => {
  const { calls, fetcher } = fakeFetcher({ message: 'starting' }, { status: 503 });
  await withOutput(async (output) => {
    const error = await rejectionOf(runAgentIdentity({ env: env({ GITHUB_OUTPUT: output }), fetcher,
      out: { write: () => undefined } }));
    expectRefusal(error, healthUrl, 'HTTP 503');
    assert.equal(calls.length, 1, 'a 503 is not retried');
    const written = await rejectionOf(readFile(output, 'utf8'));
    assert.ok(written instanceof Error, 'a refused read leaves the step outputs empty');
  });
});

test('any other non-200 answer is refused with the observed status', async () => {
  for (const status of [204, 301, 400, 404, 500, 502]) {
    const { fetcher } = fakeFetcher(healthBody(), { status });
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, `HTTP ${status}`);
  }
});

test('a timeout or transport failure is refused with its cause', async () => {
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  for (const failure of [timeout, new Error('getaddrinfo ENOTFOUND d1pfqujqt29n11.cloudfront.net')]) {
    const { fetcher } = fakeFetcher(failure);
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, 'the request failed:', failure.message);
  }
});

test('bad JSON is refused, never read as an identity', async () => {
  for (const body of ['{', '{"status":"ok",}', '', '<html>503</html>']) {
    const { fetcher } = fakeFetcher(body);
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, 'the body is not the expected JSON');
  }
});

test('a body that is not the expected shape is refused', async () => {
  for (const body of ['null', '[]', '"ok"']) {
    const { fetcher } = fakeFetcher(body);
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, 'the body is not a health object');
  }
  for (const [body, observed] of [
    [{ agent_commit: agentCommit, agent_image_digest: agentImageDigest }, 'undefined'],
    [healthBody({ status: 'starting' }), '"starting"'],
    [healthBody({ status: true }), 'true'],
  ]) {
    const { fetcher } = fakeFetcher(body);
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, observed);
  }
});

test('a malformed agent_commit is refused', async () => {
  for (const value of [undefined, null, '', 'c'.repeat(39), `${agentCommit}0`, agentCommit.toUpperCase(),
     12345, ` ${agentCommit}`]) {
    const { fetcher } = fakeFetcher(healthBody({ agent_commit: value }));
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, 'agent_commit', '40-character lowercase hex commit');
  }
});

test('a malformed agent_image_digest is refused', async () => {
  for (const value of [undefined, null, '', `sha256:${'d'.repeat(63)}`, `sha256:${'D'.repeat(64)}`,
     `md5:${'d'.repeat(64)}`, 'sha256:not-a-digest', 42]) {
    const { fetcher } = fakeFetcher(healthBody({ agent_image_digest: value }));
    const error = await rejectionOf(readAgentIdentity(env(), fetcher));
    expectRefusal(error, healthUrl, 'agent_image_digest', 'sha256:<64 lowercase hex> image digest');
  }
});

test('a missing or non-HTTPS AGENT_URL is refused before any request', async () => {
  for (const [value, part] of [[undefined, 'AGENT_URL is not set'],
    ['', 'AGENT_URL is not set'], ['http://d1pfqujqt29n11.cloudfront.net', 'is not an HTTPS URL'],
    ['d1pfqujqt29n11.cloudfront.net', 'is not an HTTPS URL']]) {
    const { calls, fetcher } = fakeFetcher(healthBody());
    const error = await rejectionOf(readAgentIdentity(env({ AGENT_URL: value }), fetcher));
    expectRefusal(error, part);
    assert.equal(calls.length, 0, `${String(value)}: no request is made`);
  }
});
