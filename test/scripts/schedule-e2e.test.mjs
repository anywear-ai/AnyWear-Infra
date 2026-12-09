import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dispatchScheduledGate, SCHEDULE_OPERATIONS, SCHEDULE_TRIGGERS,
  schedulePayload, validateScheduleEntry } from '../../scripts/schedule-e2e.mjs';

// Issue #344: the scheduled entry's dispatcher. The three menu operations map to the
// three E2E triggers ADR 0033 §8 defines, the expected commits are `full`-only, and
// the dispatch exposes the created run to the same observation the deploy chain uses.
const serviceCommit = 'b'.repeat(40);
const clientCommit = 'c'.repeat(40);
const agentCommit = 'd'.repeat(40);
const agentImageDigest = `sha256:${'e'.repeat(64)}`;
const agentUrl = 'https://d1pfqujqt29n11.cloudfront.net';
const key = 'https://github.com/anywear-ai/AnyWear-Infra/actions/runs/77';
const createdUrl = 'https://github.com/anywear-ai/AnyWear-E2E/actions/runs/4242';
const env = (overrides = {}) => ({
  GITHUB_REPOSITORY: 'anywear-ai/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265',
  GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_EVENT_NAME: 'schedule', AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1',
  ENABLE_BETA_MUTATION: 'true', SCHEDULE_OPERATION: 'reconcile',
  EXPECTED_SERVICE_COMMIT: '', EXPECTED_CLIENT_COMMIT: '',
  EXPECTED_AGENT_COMMIT: '', EXPECTED_AGENT_IMAGE_DIGEST: '', AGENT_URL: '',
  GH_TOKEN: 'ghs_reviewed_token', ...overrides,
});

function fakeGh({ queued = [], in_progress = [], dispatchResponse, created = { id: 4242, html_url: createdUrl } } = {}) {
  const calls = [];
  const run = async (command, args) => {
    assert.equal(command, 'gh');
    calls.push([...args]);
    if (args[1] === '--method') {
      const body = dispatchResponse ?? { workflow_run_id: 4242, html_url: createdUrl };
      return { stdout: JSON.stringify(body), stderr: '' };
    }
    const status = /\?status=(queued|in_progress)/.exec(args[1]);
    if (status) {
      return { stdout: JSON.stringify({ workflow_runs: (status[1] === 'queued' ? queued : in_progress) }), stderr: '' };
    }
    if (/actions\/runs\/\d+$/.test(args[1])) return { stdout: JSON.stringify(created), stderr: '' };
    throw new Error(`unexpected gh api ${args[1]}`);
  };
  const chunks = [];
  return { calls, run, out: { write: chunk => chunks.push(chunk) }, text: () => chunks.join('') };
}

const inputFields = args => args.reduce((fields, value) => {
  const match = /^inputs\[([a-z_]+)\]=(.+)$/.exec(value);
  if (match) fields[match[1]] = match[2];
  return fields;
}, {});

test('the entry validates reviewed main, the stage switch and the operation menu', () => {
  assert.deepEqual(SCHEDULE_OPERATIONS, ['reconcile', 'smoke', 'full']);
  assert.deepEqual(SCHEDULE_TRIGGERS, { reconcile: 'scheduled', smoke: 'deploy-smoke', full: 'release-gate' });
  assert.deepEqual(validateScheduleEntry(env()),
    { operation: 'reconcile', expected_service_commit: '', expected_client_commit: '',
      expected_agent_commit: '', expected_agent_image_digest: '', agent_url: '', dispatched_by: key });
  // The nightly run reaches the entry with no inputs at all, so the workflow names
  // `reconcile`; the operation must still be one of the three.
  for (const operation of ['smoke', 'reconcile']) {
    assert.equal(validateScheduleEntry(env({ SCHEDULE_OPERATION: operation })).operation, operation);
  }
  assert.throws(() => validateScheduleEntry(env({ GITHUB_REF: 'refs/heads/feature' })), /requires reviewed main/);
  assert.throws(() => validateScheduleEntry(env({ ENABLE_BETA_MUTATION: 'false' })), /requires the stage switch open/);
  assert.throws(() => validateScheduleEntry(env({ ENABLE_BETA_MUTATION: '' })), /requires the stage switch open/);
  for (const operation of ['', 'state', 'deploy', 'manual', 'REconcile', undefined]) {
    assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: operation })),
      /requires one of reconcile, smoke, full/, String(operation));
  }
  assert.throws(() => validateScheduleEntry(env({ GITHUB_RUN_ID: '0' })), /dispatching run id/);
});

test('only full takes an expected commit, and full requires the Service commit', () => {
  assert.deepEqual(validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full', EXPECTED_SERVICE_COMMIT: serviceCommit })),
  { operation: 'full', expected_service_commit: serviceCommit, expected_client_commit: '',
    expected_agent_commit: '', expected_agent_image_digest: '', agent_url: '', dispatched_by: key });
  for (const bad of ['', 'b'.repeat(39), `${serviceCommit}0`, 'B'.repeat(40), ' not-a-sha ']) {
    assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full', EXPECTED_SERVICE_COMMIT: bad })),
      /expected_service_commit for a full gate run/, JSON.stringify(bad));
  }
  // The Client commit is optional with full and must still be a commit.
  assert.doesNotThrow(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, EXPECTED_CLIENT_COMMIT: clientCommit })));
  assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, EXPECTED_CLIENT_COMMIT: 'short' })), /expected_client_commit/);
  // reconcile and smoke accept neither.
  for (const operation of ['reconcile', 'smoke']) {
    for (const overrides of [{ EXPECTED_SERVICE_COMMIT: serviceCommit }, { EXPECTED_CLIENT_COMMIT: clientCommit }]) {
      assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: operation, ...overrides })),
        /Only full accepts an expected commit/, `${operation} ${JSON.stringify(overrides)}`);
    }
  }
});

// #416: the agent triple is a `full`-only member, given together, and it needs the
// Service revision it serves.
const agentTriple = (overrides = {}) => ({ EXPECTED_AGENT_COMMIT: agentCommit,
  EXPECTED_AGENT_IMAGE_DIGEST: agentImageDigest, AGENT_URL: agentUrl, ...overrides });

test('only full takes the agent triple, and the triple is given together with a Service commit', () => {
  assert.deepEqual(validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, ...agentTriple() })),
  { operation: 'full', expected_service_commit: serviceCommit, expected_client_commit: '',
    expected_agent_commit: agentCommit, expected_agent_image_digest: agentImageDigest, agent_url: agentUrl,
    dispatched_by: key });
  // reconcile and smoke refuse each member, given alone or together.
  for (const operation of ['reconcile', 'smoke']) {
    for (const overrides of [{ EXPECTED_AGENT_COMMIT: agentCommit },
      { EXPECTED_AGENT_IMAGE_DIGEST: agentImageDigest }, { AGENT_URL: agentUrl }, agentTriple()]) {
      assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: operation, ...overrides })),
        /Only full accepts an expected commit or the agent inputs/, `${operation} ${JSON.stringify(overrides)}`);
    }
  }
  // A partial triple is refused: an agent revision without the endpoint or the image
  // the gate compares cannot be dispatched.
  for (const triple of [{ EXPECTED_AGENT_COMMIT: agentCommit },
    { EXPECTED_AGENT_IMAGE_DIGEST: agentImageDigest },
    { AGENT_URL: agentUrl },
    { EXPECTED_AGENT_COMMIT: agentCommit, AGENT_URL: agentUrl },
    { EXPECTED_AGENT_COMMIT: agentCommit, EXPECTED_AGENT_IMAGE_DIGEST: agentImageDigest },
    { EXPECTED_AGENT_IMAGE_DIGEST: agentImageDigest, AGENT_URL: agentUrl }]) {
    assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
      EXPECTED_SERVICE_COMMIT: serviceCommit, ...triple })),
    /The agent inputs are accepted together only; missing /, JSON.stringify(triple));
  }
  // The triple without the Service revision it serves is refused by the Service
  // commit's own requirement, which runs first.
  assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full', ...agentTriple() })),
    /expected_service_commit for a full gate run/);
  // Each member keeps its shape.
  assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, ...agentTriple({ EXPECTED_AGENT_COMMIT: 'short' }) })),
  /expected_agent_commit/);
  assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, ...agentTriple({ EXPECTED_AGENT_IMAGE_DIGEST: `sha256:${'e'.repeat(63)}` }) })),
  /expected_agent_image_digest/);
  assert.throws(() => validateScheduleEntry(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, ...agentTriple({ AGENT_URL: 'http://d1pfqujqt29n11.cloudfront.net' }) })),
  /agent_url/);
});

test('each operation maps to exactly its E2E trigger and payload', () => {
  assert.deepEqual(schedulePayload(env()), { operation: 'reconcile', trigger: 'scheduled', dispatched_by: key });
  assert.deepEqual(schedulePayload(env({ SCHEDULE_OPERATION: 'smoke' })),
    { operation: 'smoke', trigger: 'deploy-smoke', dispatched_by: key });
  assert.deepEqual(schedulePayload(env({ SCHEDULE_OPERATION: 'full', EXPECTED_SERVICE_COMMIT: serviceCommit,
    EXPECTED_CLIENT_COMMIT: clientCommit })),
  { operation: 'full', trigger: 'release-gate', expected_service_commit: serviceCommit,
    expected_client_commit: clientCommit, dispatched_by: key });
  // A full without a Client commit names only the Service one.
  assert.deepEqual(schedulePayload(env({ SCHEDULE_OPERATION: 'full', EXPECTED_SERVICE_COMMIT: serviceCommit })),
    { operation: 'full', trigger: 'release-gate', expected_service_commit: serviceCommit, dispatched_by: key });
  // #416: a full re-gate may name the pair, and only then does the payload carry the
  // three agent keys. A triple-less full renders `agent=-` on the gate run.
  const withPair = schedulePayload(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit, ...agentTriple() }));
  assert.deepEqual(withPair, { operation: 'full', trigger: 'release-gate',
    expected_service_commit: serviceCommit, expected_agent_commit: agentCommit,
    expected_agent_image_digest: agentImageDigest, agent_url: agentUrl, dispatched_by: key });
  assert.equal(Object.hasOwn(schedulePayload(env({ SCHEDULE_OPERATION: 'full',
    EXPECTED_SERVICE_COMMIT: serviceCommit })), 'expected_agent_commit'), false);
  // No payload restates the worker slot offset: the E2E workflow's reviewed default
  // is `0`, which every one of these triggers requires.
  for (const payload of [schedulePayload(env()), schedulePayload(env({ SCHEDULE_OPERATION: 'smoke' })),
    schedulePayload(env({ SCHEDULE_OPERATION: 'full', EXPECTED_SERVICE_COMMIT: serviceCommit })), withPair]) {
    assert.equal(Object.hasOwn(payload, 'worker_slot_offset'), false);
  }
});

test('the dispatch sends the payload once and exposes the created run to the observation', async () => {
  await withOutput(async output => {
    const gh = fakeGh();
    const result = await dispatchScheduledGate({ env: env({ GITHUB_OUTPUT: output }),
      run: gh.run, out: gh.out });
    assert.equal(result.dispatched, true);
    assert.equal(result.run_id, 4242);
    assert.equal(result.run_url, createdUrl);
    const post = gh.calls.find(args => args.includes('--method'));
    assert.equal(post[3], 'repos/anywear-ai/AnyWear-E2E/actions/workflows/beta-e2e.yml/dispatches');
    assert.deepEqual(inputFields(post), schedulePayload(env()));
    assert.equal(await readFile(output, 'utf8'), `run_url=${createdUrl}\nrun_id=4242\nreceipt=created\n`);
    assert.match(gh.text(), /Dispatched gate run reconcile\/scheduled/);
  });
});

test('a re-run dispatches even when an active run name already carries the key', async () => {
  await withOutput(async output => {
    const existingUrl = 'https://github.com/anywear-ai/AnyWear-E2E/actions/runs/999';
    const active = { id: 999, html_url: existingUrl,
      display_title: 'Beta E2E gate: reconcile · scheduled · - · by ' + key };
    const gh = fakeGh({ queued: [active], in_progress: [active] });
    const result = await dispatchScheduledGate({ env: env({ GITHUB_OUTPUT: output }),
      run: gh.run, out: gh.out });
    assert.equal(result.dispatched, true, 'the scheduled entry dispatches on every invocation');
    assert.equal(result.receipt, 'created');
    assert.equal(result.run_id, 4242, 'the run it created, not the active run that already carried the key');
    assert.equal(gh.calls.filter(args => args.includes('--method')).length, 1);
    assert.deepEqual(gh.calls.filter(args => /\?status=/.test(String(args[1]))), [],
      'no pre-dispatch listing is read, so the active run is never adopted');
    assert.equal(await readFile(output, 'utf8'), `run_url=${createdUrl}\nrun_id=4242\nreceipt=created\n`);
  });
});

test('the dispatch refuses a missing token, a closed scope and an invalid operation before any call', async () => {
  for (const [overrides, expectation] of [
    [{ GH_TOKEN: '' }, /write-scoped AnyWear-E2E App token/],
    [{ GITHUB_REF: 'refs/heads/feature' }, /requires reviewed main/],
    [{ ENABLE_BETA_MUTATION: 'false' }, /requires the stage switch open/],
    [{ SCHEDULE_OPERATION: 'deploy' }, /requires one of reconcile, smoke, full/],
    [{ SCHEDULE_OPERATION: 'smoke', EXPECTED_SERVICE_COMMIT: serviceCommit }, /Only full accepts an expected commit/],
    [{ SCHEDULE_OPERATION: 'full' }, /expected_service_commit for a full gate run/],
  ]) {
    const gh = fakeGh();
    await assert.rejects(dispatchScheduledGate({ env: env(overrides), run: gh.run, out: gh.out }),
      expectation, JSON.stringify(overrides));
    assert.deepEqual(gh.calls, [], `${JSON.stringify(overrides)}: no GitHub call precedes the refusal`);
  }
});

const withOutput = async body => {
  const directory = await mkdtemp(path.join(tmpdir(), 'anywear-scheduled-qualification-'));
  try {
    return await body(path.join(directory, 'output'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
