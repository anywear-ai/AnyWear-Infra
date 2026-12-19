import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { DIGEST, parseJson, SHA } from './lib/json-contract.mjs';

// #416: the credential-free live agent read.
//
// The deploy chain's `e2e-gate` job reads the agent revision it is about to pair
// with the Service revision it just deployed, before it dispatches the E2E gate and
// before it mints the App token. The read is one public `GET <AGENT_URL>/chat/health`:
// no credential of any kind is sent, the signal is a 15-second timeout, and the
// response is held to the endpoint's delivered contract (`status: ok`, a 40-hex
// `agent_commit`, a `sha256:<64hex>` `agent_image_digest`).
//
// Every result other than that exact identity fails the step. A 503 (the agent is
// still starting), any other status, a timeout or transport failure, bad JSON, a
// body that is not the expected shape and a malformed identity are all refusals:
// the error names the endpoint and the observed status or cause and states the
// remedy, and this program dispatches nothing. There is no fallback to an empty
// identity and no service-only downgrade — the automatic chain either names the
// pair or produces no gate run at all.
export const AGENT_IDENTITY_TIMEOUT_MS = 15_000;
const HTTP_OK = 200;
const AGENT_HEALTH_PATH = '/chat/health';
const HTTPS_URL = /^https:\/\/[^\s]+$/;

const REMEDY = 'finish deploy-agent for this revision and re-run this deployment\'s gate job.';

/** The refusal: the endpoint, the failure and the action that makes the next run readable. */
function refused(url, cause) {
  return new Error(`Refusing the gate: the live agent identity could not be read from ${url} (${cause}); ${REMEDY}`);
}

function agentBaseUrl(value) {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Refusing the gate: AGENT_URL is not set, so the live agent identity cannot be read; ${REMEDY}`);
  }
  if (!HTTPS_URL.test(value)) {
    throw new Error(`Refusing the gate: the live agent endpoint "${value}" is not an HTTPS URL; ${REMEDY}`);
  }
  return value;
}

/** The one endpoint this read touches: `<AGENT_URL>/chat/health`. */
export function agentHealthUrl(agentUrl) {
  return new URL(AGENT_HEALTH_PATH, `${agentUrl}/`);
}

/**
 * Read and validate the live agent identity. Returns the three frozen values; any
 * other outcome throws the refusal, so no caller can read a partial identity.
 * `fetcher` is injected so tests exercise the real read and validation without a
 * network.
 */
export async function readAgentIdentity(env = process.env, fetcher = fetch) {
  const agentUrl = agentBaseUrl(env.AGENT_URL);
  const healthUrl = agentHealthUrl(agentUrl);
  let response;
  try {
    response = await fetcher(healthUrl, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(AGENT_IDENTITY_TIMEOUT_MS),
    });
  } catch (error) {
    throw refused(healthUrl.href, `the request failed: ${error?.message ?? error}`);
  }
  if (response?.status !== HTTP_OK) {
    throw refused(healthUrl.href, `HTTP ${response?.status}`);
  }
  let health;
  try {
    health = parseJson(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    throw refused(healthUrl.href, `the body is not the expected JSON (${error?.message ?? error})`);
  }
  if (health === null || typeof health !== 'object' || Array.isArray(health)) {
    throw refused(healthUrl.href, 'the body is not a health object');
  }
  if (health.status !== 'ok') {
    throw refused(healthUrl.href, `the health status is ${JSON.stringify(health.status)}, expected "ok"`);
  }
  if (typeof health.agent_commit !== 'string' || !SHA.test(health.agent_commit)) {
    throw refused(healthUrl.href,
      `agent_commit ${JSON.stringify(health.agent_commit)} is not a 40-character lowercase hex commit`);
  }
  if (typeof health.agent_image_digest !== 'string' || !DIGEST.test(health.agent_image_digest)) {
    throw refused(healthUrl.href,
      `agent_image_digest ${JSON.stringify(health.agent_image_digest)} is not a sha256:<64 lowercase hex> image digest`);
  }
  return Object.freeze({
    agent_url: agentUrl,
    agent_commit: health.agent_commit,
    agent_image_digest: health.agent_image_digest,
  });
}

/** The one line the step log shows: the endpoint and both identity values. */
export function agentIdentityLine(identity) {
  return `Live agent identity at ${agentHealthUrl(identity.agent_url).href}:`
    + ` agent_commit ${identity.agent_commit}, agent_image_digest ${identity.agent_image_digest}.`;
}

/**
 * Freeze the identity as the step's outputs (`agent_url`, `agent_commit`,
 * `agent_image_digest`) and print the line naming them. The dispatch and the
 * observation steps read these outputs, so the pair the gate is dispatched with and
 * the pair the gate job later asserts against come from this one read.
 */
export async function publishAgentIdentity({ env = process.env, identity, out = process.stdout } = {}) {
  if (typeof env.GITHUB_OUTPUT === 'string' && env.GITHUB_OUTPUT !== '') {
    await appendFile(env.GITHUB_OUTPUT, `agent_url=${identity.agent_url}\n`
      + `agent_commit=${identity.agent_commit}\n`
      + `agent_image_digest=${identity.agent_image_digest}\n`);
  }
  out.write(`${agentIdentityLine(identity)}\n`);
  return identity;
}

/** The step body: read, validate, freeze the outputs and print the one line. */
export async function runAgentIdentity({ env = process.env, fetcher = fetch, out = process.stdout } = {}) {
  return publishAgentIdentity({ env, out, identity: await readAgentIdentity(env, fetcher) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runAgentIdentity();
  } catch (error) {
    process.stderr.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  }
}
