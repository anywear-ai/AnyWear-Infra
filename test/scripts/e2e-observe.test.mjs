import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HOLD_CEILING_MS, OBSERVATION_INTERVAL_MS, observeGateRun, RUN_READ_ATTEMPTS,
  runReadWaits } from '../../scripts/e2e-dispatch.mjs';
import { runGateObservation } from '../../scripts/e2e-observe.mjs';

// #338/#354: the gate recorder's exit codes and its three-value vocabulary. Nothing
// else imports `scripts/e2e-observe.mjs`, so without this file an inverted
// 0/1 would leave every other test green. The entry is the one place that maps the
// observed state to the job's conclusion:
//
//   receipt not_submitted, no run   -> failed, exit 0 (the dispatch step already reddened the job)
//   no run, any other receipt       -> unobserved, exit 1
//   dispatched run unreadable       -> unobserved, exit 1
//   terminal non-success / ceiling / success -> one verdict, exit 0
//
// Every case writes real `$GITHUB_STEP_SUMMARY` and `$GITHUB_OUTPUT` files and moves
// its clock only through the injected wait, so no test sleeps.
const clockStart = 1_700_000_000_000;
const createdUrl = 'https://github.com/anywear-ai/AnyWear-E2E/actions/runs/4242';
const runPath = 'repos/anywear-ai/AnyWear-E2E/actions/runs/4242';
const serviceCommit = 'b'.repeat(40);
const waitsMs = runReadWaits().reduce((total, value) => total + value, 0);
const runState = (status, conclusion = null, extra = {}) => ({ id: 4242, status, conclusion, html_url: createdUrl,
  created_at: new Date(clockStart).toISOString(), ...extra });
const notFoundError = () => {
  const error = new Error('Command failed: gh api repos/anywear-ai/AnyWear-E2E/actions/runs/4242');
  error.stdout = '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/actions/workflow-runs","status":"404"}';
  return error;
};

function fakeGh({ reads, jobs = { jobs: [] } }) {
  const calls = [];
  let index = 0;
  const run = async (command, args) => {
    assert.equal(command, 'gh');
    calls.push([...args]);
    const requestPath = String(args[1]);
    if (requestPath.endsWith('/jobs')) {
      if (jobs instanceof Error) throw jobs;
      return { stdout: JSON.stringify(jobs), stderr: '' };
    }
    assert.equal(requestPath, runPath);
    const entry = reads[Math.min(index, reads.length - 1)];
    index += 1;
    if (entry instanceof Error) throw entry;
    return { stdout: JSON.stringify(entry), stderr: '' };
  };
  return { calls, run };
}

const observationClock = () => {
  let current = clockStart;
  const waits = [];
  return { waits, now: () => current, wait: async milliseconds => { waits.push(milliseconds); current += milliseconds; } };
};

async function withOutputs(body) {
  const directory = await mkdtemp(path.join(tmpdir(), 'anywear-observe-'));
  try {
    const summary = path.join(directory, 'summary.md');
    const output = path.join(directory, 'output');
    await writeFile(summary, '');
    await writeFile(output, '');
    return await body({ directory, summary, output });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function observeEntry({ env = {}, reads = [], jobs } = {}) {
  return withOutputs(async ({ summary, output }) => {
    const gh = fakeGh({ reads, jobs });
    const clock = observationClock();
    const chunks = [];
    const code = await runGateObservation({
      env: { GH_TOKEN: 'ghs_read_only', ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output },
      run: gh.run, wait: clock.wait, now: clock.now, out: { write: chunk => chunks.push(chunk) },
    });
    return { code, calls: gh.calls, waits: clock.waits, log: chunks.join(''),
      summary: await readFile(summary, 'utf8'), output: await readFile(output, 'utf8') };
  });
}

const dispatchCalls = calls => calls.filter(args => args.includes('--method'));

test('a not_submitted receipt with no recorded run exits zero and says nothing was submitted', async () => {
  const result = await observeEntry({ env: { SERVICE_COMMIT: serviceCommit, E2E_RECEIPT: 'not_submitted' } });
  assert.equal(result.code, 0, 'the recorder does not add a failure to a job that is already red elsewhere');
  assert.deepEqual(result.calls, [], 'nothing is read when the dispatch proves nothing was submitted');
  assert.equal(result.summary, 'E2E gate failed: no dispatched run id or URL was recorded by the dispatch step'
    + ` (receipt: not_submitted), so this deployment names no gate run for Service commit ${serviceCommit}.\n`);
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.log.includes('::warning::'), false);
});

test('no recorded run without a not_submitted receipt records unobserved and exits non-zero', async () => {
  for (const [receipt, cause] of [[undefined, /wrote no receipt/],
    ['acceptance_unknown', /recorded receipt acceptance_unknown/], ['created', /recorded receipt created/]]) {
    const result = await observeEntry({ env: { SERVICE_COMMIT: serviceCommit,
      ...(receipt === undefined ? {} : { E2E_RECEIPT: receipt }) } });
    assert.equal(result.code, 1, `${String(receipt)}: a run may exist that this step cannot name`);
    assert.deepEqual(result.calls, [], 'nothing is read');
    assert.match(result.summary, /^E2E gate unobserved: .* could not be read \(/);
    assert.match(result.summary, cause);
    assert.match(result.summary, /after 0 reads over 15000 ms of waits/);
    assert.equal(result.output, 'outcome=unobserved\n');
    assert.equal(result.summary.includes('hold ceiling'), false);
    assert.equal(result.log.includes('::error::'), true);
  }
});

test('the opening observation read retries a 404 against the same id', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [notFoundError(), notFoundError(), notFoundError(), notFoundError(), runState('completed', 'success')],
  });
  assert.equal(result.code, 0);
  assert.equal(result.output, 'outcome=passed\n');
  assert.equal(result.calls.length, 5, 'the four 404 answers are retried and the fifth read succeeds');
  assert.deepEqual(result.calls.map(args => args[1]), Array(5).fill(runPath),
    'every retry reads the same by-id path, nothing else');
  assert.deepEqual(result.waits, [1000, 2000, 4000, 8000], 'the waits are the schedule, in order');
  const retrying = result.log.split('\n').filter(line => line.includes('retrying'));
  assert.equal(retrying.length, 4, 'the fifth read logs no retry');
  retrying.forEach((line, index) => {
    assert.equal(line, `the by-id read of the dispatched gate run ${createdUrl} answered 404`
      + ` on attempt ${index + 1}/5; retrying in ${[1000, 2000, 4000, 8000][index]} ms`);
  });
  assert.match(result.log, /is run 4242 \(read attempt 5\/5\)/);
  assert.equal(dispatchCalls(result.calls).length, 0, 'the observation never dispatches');
});

test('every read answering 404 records unobserved with the reads and the receipt', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created', SERVICE_COMMIT: serviceCommit },
    reads: [notFoundError()],
  });
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, RUN_READ_ATTEMPTS, 'five bounded reads and no more');
  assert.deepEqual(result.calls.map(args => args[1]), Array(RUN_READ_ATTEMPTS).fill(runPath));
  assert.deepEqual(result.waits, [1000, 2000, 4000, 8000]);
  assert.equal(result.output, 'outcome=unobserved\n');
  assert.equal(result.summary, `E2E gate unobserved: ${createdUrl} could not be read`
    + ` (every read answering 404) after 5 reads over ${waitsMs} ms of waits; dispatch receipt: created,`
    + ` so no gate verdict was recorded for Service commit ${serviceCommit}.\n`);
  assert.equal(result.summary.includes('hold ceiling'), false, 'a read failure is not the ceiling');
  assert.equal(result.log.includes('::error::'), true);
  const retrying = result.log.split('\n').filter(line => line.includes('retrying'));
  assert.equal(retrying.length, 4, 'the retry is legible up to the bounded fifth read');
});

test('a read failure other than 404 records unobserved with the cause and no retry', async () => {
  for (const [message, pattern] of [['gh: HTTP 401 Bad credentials', /gh: HTTP 401 Bad credentials/],
    ['gh: HTTP 403 Forbidden', /gh: HTTP 403 Forbidden/],
    ['gh: HTTP 500 Internal Server Error', /gh: HTTP 500 Internal Server Error/],
    ['gh: HTTP 502 Bad Gateway', /gh: HTTP 502 Bad Gateway/]]) {
    const result = await observeEntry({
      env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'adopted' },
      reads: [new Error(message)],
    });
    assert.equal(result.code, 1, message);
    assert.equal(result.calls.length, 1, `${message}: one read, no retry`);
    assert.deepEqual(result.waits, [], `${message}: no wait is scheduled`);
    assert.equal(result.output, 'outcome=unobserved\n');
    assert.match(result.summary, /^E2E gate unobserved: /);
    assert.match(result.summary, pattern);
    assert.match(result.summary, /after 1 reads over 15000 ms of waits; dispatch receipt: adopted,/);
    assert.match(result.summary, /no gate verdict was recorded/);
    assert.equal(result.summary.includes('hold ceiling'), false);
  }
});

test('a 200 naming another run id records unobserved with id-mismatch and names both ids', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [{ id: 999, status: 'completed', conclusion: 'success', html_url: 'https://github.com/anywear-ai/AnyWear-E2E/actions/runs/999' }],
  });
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 1, 'an identity mismatch consumes no retry');
  assert.equal(result.output, 'outcome=unobserved\n');
  assert.match(result.summary, /could not be read \(the run API answered run 999, not run 4242\)/);
  assert.equal(result.summary.includes('concluded success'), false, 'the other run\'s verdict is never recorded');
});

test('a body that is not a run records unobserved with read-failed', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [null],
  });
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 1, 'a malformed body consumes no retry');
  assert.equal(result.output, 'outcome=unobserved\n');
  assert.match(result.summary, /could not be read \(the read body is null\)/);
});

test('a terminal non-success run whose job list cannot be read still records its conclusion', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created', SERVICE_COMMIT: serviceCommit },
    reads: [runState('completed', 'failure')],
    jobs: new Error('gh: HTTP 502 Bad Gateway'),
  });
  assert.equal(result.code, 0, 'the conclusion stands and the deployment verdict is unchanged');
  assert.deepEqual(result.waits, []);
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.summary, `E2E gate failed: ${createdUrl} concluded failure`
    + ` for Service commit ${serviceCommit}; failed job(s): none named`
    + ' (the job list could not be read: gh: HTTP 502 Bad Gateway).\n');
  assert.match(result.log, /^::warning::E2E gate failed:/m, 'the unread job list is a warning');
});

test('a malformed job-list body after a non-success conclusion keeps the conclusion', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [runState('completed', 'failure')],
    jobs: { runs: [] },
  });
  assert.equal(result.code, 0, 'a malformed job list is not a verdict and never fails the observation');
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.summary, `E2E gate failed: ${createdUrl} concluded failure;`
    + ' failed job(s): none named (the job list could not be read: the response is not a job list).\n');
  assert.match(result.log, /^::warning::E2E gate failed:/m);
});

test('a terminal non-success run records failed and exits zero', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [runState('completed', 'failure')],
    jobs: { jobs: [{ name: 'full', conclusion: 'failure' }, { name: 'record', conclusion: 'failure' }] },
  });
  assert.equal(result.code, 0, 'the deployment verdict stands: a red qualification is a red E2E run');
  assert.equal(result.summary, `E2E gate failed: ${createdUrl} concluded failure`
    + '; failed job(s): full, record.\n');
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.log.includes('::warning::'), false);
});

test('a passed run records passed and exits zero', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created', SERVICE_COMMIT: serviceCommit },
    reads: [runState('completed', 'success')],
  });
  assert.equal(result.code, 0);
  assert.equal(result.summary, `E2E gate passed: ${createdUrl} concluded success`
    + ` for Service commit ${serviceCommit}.\n`);
  assert.equal(result.output, 'outcome=passed\n');
});

// #416: the deploy chain's Runtime gate job asserts the dispatched run's name against
// the pair the deployment dispatched. Both members come from the same inputs the
// dispatch used, so the check cannot drift from the payload.
const agentCommit = 'c'.repeat(40);
const otherService = 'e'.repeat(40);
const otherAgent = 'f'.repeat(40);
const deployEnv = overrides => ({
  E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created', SERVICE_COMMIT: serviceCommit,
  AGENT_COMMIT: agentCommit, INFRA_OPERATION: 'deploy-runtime', DELIVERY_TRIGGER: 'deploy', ...overrides,
});
const gateRunName = third => `Beta E2E gate: full · deploy-gate · ${third} · by ${key}`;
const key = 'https://github.com/anywear-ai/AnyWear-Infra/actions/runs/77';
const pairRefusal = (segment, dispatched) => `Refusing the gate: the dispatched gate run ${createdUrl}`
  + ` is named "${segment}", not the pair this deployment dispatched (${dispatched}).`;

test('a green run whose name states the dispatched pair records passed with both commits', async () => {
  const result = await observeEntry({
    env: deployEnv(),
    reads: [runState('completed', 'success',
      { display_title: gateRunName(`service=${serviceCommit} agent=${agentCommit}`) })],
  });
  assert.equal(result.code, 0);
  assert.equal(result.output, 'outcome=passed\n');
  assert.equal(result.summary, `E2E gate passed: ${createdUrl} concluded success`
    + ` for Service ${serviceCommit} + agent ${agentCommit}.\n`);
  assert.equal(result.log.includes('::error::'), false);
});

test('a green run whose name states another pair records the refusal and exits non-zero', async () => {
  const otherPair = `service=${otherService} agent=${otherAgent}`;
  const result = await observeEntry({
    env: deployEnv(),
    reads: [runState('completed', 'success', { display_title: gateRunName(otherPair) })],
  });
  const refusal = pairRefusal(otherPair, `service=${serviceCommit} agent=${agentCommit}`);
  assert.equal(result.code, 1, 'a refused gate turns the job red');
  assert.equal(result.output, 'outcome=failed\n', 'the run\'s own success is not recorded as passed');
  assert.equal(result.summary, `${refusal}\n`, 'the refusal text is the one outcome line');
  assert.match(result.log, /^::error::Refusing the gate: /m, 'the refusal carries the ::error:: annotation');
  assert.equal(result.summary.includes('E2E gate passed'), false);
});

test('a green run whose name is unknown-shaped records the first refusal and exits non-zero', async () => {
  const title = `${gateRunName(`service=${serviceCommit} agent=${agentCommit}`)} · extra`;
  const segment = `service=${serviceCommit} agent=${agentCommit}`;
  const result = await observeEntry({
    env: deployEnv(),
    reads: [runState('completed', 'success', { display_title: title })],
  });
  const refusal = `Refusing the gate: the dispatched gate run ${createdUrl} is named "${title}",`
    + ` whose third segment "${segment}" is neither "-", a Service commit, nor "service=<sha> agent=<sha>";`
    + ` this deployment dispatched service=${serviceCommit} agent=${agentCommit}.`;
  assert.equal(result.code, 1);
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.summary, `${refusal}\n`);
  assert.match(result.log, /^::error::Refusing the gate: /m);
});

test('a publish-client smoke gate job asserts no pair and keeps the agent-free wording', async () => {
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created', SERVICE_COMMIT: '',
      INFRA_OPERATION: 'publish-client', DELIVERY_TRIGGER: 'publish' },
    reads: [runState('completed', 'success',
      { display_title: `Beta E2E gate: smoke · deploy-smoke · service=- agent=- · by ${key}` })],
  });
  assert.equal(result.code, 0, 'a smoke dispatch carries no expectation, so its name is not asserted');
  assert.equal(result.output, 'outcome=passed\n');
  assert.equal(result.summary, `E2E gate passed: ${createdUrl} concluded success.\n`);
});

test('a deployment that dispatched a pair but cannot state it records failed and exits non-zero', async () => {
  const result = await observeEntry({
    env: deployEnv({ AGENT_COMMIT: '' }),
    reads: [runState('completed', 'success',
      { display_title: gateRunName(`service=${serviceCommit} agent=${agentCommit}`) })],
  });
  assert.equal(result.code, 1);
  assert.equal(result.output, 'outcome=failed\n');
  assert.deepEqual(result.calls, [], 'the run is not read when its pair cannot be derived');
  assert.match(result.summary, /^E2E gate failed: .*qualification pair this deployment dispatched could not be derived/);
  assert.match(result.summary, /Invalid live agent commit/);
  assert.match(result.summary, new RegExp(`for Service commit ${serviceCommit}\\.\\n$`));
});

test('the ceiling keeps failed with a warning and exits zero', async () => {
  // The run was created 55 minutes before the observation starts, so the deadline
  // has already passed on the first read: no wait is needed to reach the ceiling.
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created', SERVICE_COMMIT: serviceCommit },
    reads: [runState('in_progress', null, { created_at: new Date(clockStart - HOLD_CEILING_MS).toISOString() })],
  });
  assert.equal(result.code, 0, 'the ceiling is a warning, not a failed deployment');
  assert.deepEqual(result.waits, [], 'the deadline had already passed, so nothing was waited');
  assert.match(result.log, /^::warning::E2E gate failed:/m, 'the ceiling carries a ::warning');
  assert.equal(result.summary, `E2E gate failed: ${createdUrl} had not reached a terminal state`
    + ` when the 55-minute hold ceiling was reached for Service commit ${serviceCommit}.\n`);
  assert.equal(result.output, 'outcome=failed\n');
});

test('an authentication failure inside the final interval records unobserved', async () => {
  const reads = [...Array(109).fill(runState('in_progress')), new Error('gh: HTTP 401 Bad credentials')];
  const result = await observeEntry({ env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads });
  assert.equal(result.code, 1, 'a token that failed inside the interval is a read failure, not the ceiling');
  assert.equal(result.output, 'outcome=unobserved\n');
  assert.match(result.summary, /could not be read \(gh: HTTP 401 Bad credentials\) after 1 reads over 15000 ms of waits/);
  assert.equal(result.summary.includes('hold ceiling'), false);
  assert.match(result.log, /^::error::E2E gate unobserved:/m);
  assert.equal(result.waits.reduce((total, value) => total + value, 0), HOLD_CEILING_MS - 30_000,
    'the failure happened inside the last interval before the ceiling');
  assert.equal(result.calls.at(-1)[1], runPath);
});

test('the hold deadline is created_at plus the ceiling even when the opening read is retried', async () => {
  // The run was created 54 minutes and 30 seconds before the observation starts, so
  // only 30 seconds remain: the opening 404 does not move the bound.
  const createdAtMs = clockStart - (HOLD_CEILING_MS - 30_000);
  const createdAt = new Date(createdAtMs).toISOString();
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [notFoundError(), runState('in_progress', null, { created_at: createdAt })],
  });
  assert.equal(result.code, 0, 'the ceiling is the hold\'s own bound');
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.summary.includes('hold ceiling was reached'), true);
  // The logged ceiling is exactly created_at + 55 minutes; the observation started
  // 30 seconds after that instant's minute, so now() + 55 minutes would differ.
  const ceilingLine = `Observing gate run ${createdUrl}: interval ${OBSERVATION_INTERVAL_MS} ms,`
    + ` hold ceiling ${new Date(createdAtMs + HOLD_CEILING_MS).toISOString()}.`;
  assert.equal(result.log.split('\n').filter(line => line.startsWith('Observing gate run')).length, 1,
    'exactly one observation line establishes the ceiling');
  assert.ok(result.log.split('\n').includes(ceilingLine),
    `the logged ceiling is created_at + 55 minutes: ${ceilingLine}`);
  assert.equal(ceilingLine.includes(new Date(clockStart + HOLD_CEILING_MS).toISOString()), false,
    'the ceiling is not now() + 55 minutes');
  // The retried opening read consumed 1000 ms of the remaining 30 seconds; the
  // observation then waits exactly the rest, never past created_at + 55 minutes.
  assert.deepEqual(result.waits, [1000, 29_000]);
  assert.equal(result.waits.reduce((total, value) => total + value, 0), 30_000);
});

test('a fifth-attempt opening read still bounds the hold at created_at plus the ceiling', async () => {
  // The run was created 54 minutes before the observation starts, so 60 seconds
  // remain; the four 404 retries consume the first 15 of them, and the bound is
  // still the run's own created_at + 55 minutes.
  const createdAtMs = clockStart - (HOLD_CEILING_MS - 60_000);
  const createdAt = new Date(createdAtMs).toISOString();
  const result = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [notFoundError(), notFoundError(), notFoundError(), notFoundError(),
      runState('in_progress', null, { created_at: createdAt })],
  });
  assert.equal(result.code, 0, 'the ceiling keeps the outcome failed, not passed');
  assert.equal(result.output, 'outcome=failed\n');
  assert.equal(result.calls.length, 6, 'five opening reads, then one interval read');
  const ceilingLine = `Observing gate run ${createdUrl}: interval ${OBSERVATION_INTERVAL_MS} ms,`
    + ` hold ceiling ${new Date(createdAtMs + HOLD_CEILING_MS).toISOString()}.`;
  assert.ok(result.log.split('\n').includes(ceilingLine),
    `the fifth-attempt opening read still logs created_at + 55 minutes: ${ceilingLine}`);
  assert.equal(ceilingLine.includes(new Date(clockStart + 15_000 + HOLD_CEILING_MS).toISOString()), false,
    'the retry cannot move the ceiling to now() + 55 minutes');
  // The retries take 15 seconds and the interval waits take the remaining 45; the
  // total wait never exceeds the time left to the fixed instant.
  assert.deepEqual(result.waits, [1000, 2000, 4000, 8000, 30_000, 15_000]);
  const waited = result.waits.reduce((total, value) => total + value, 0);
  assert.ok(waited <= 60_000, 'the total wait never exceeds the remaining time to the ceiling');
  assert.equal(waited, 60_000);
});

test('a first read answering 404 is retried and the terminal failure is still recorded', async () => {
  // AC 16's sequence: the retry never changes the conclusion the second read names.
  const jobs = { jobs: [{ name: 'full', conclusion: 'failure' }, { name: 'record', conclusion: 'failure' }] };
  const gh = fakeGh({ reads: [notFoundError(), runState('completed', 'failure')], jobs });
  const clock = observationClock();
  const result = await observeGateRun({ env: { GH_TOKEN: 'ghs_read_only' }, run: gh.run,
    wait: clock.wait, now: clock.now, out: { write: () => undefined }, runUrl: createdUrl });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.conclusion, 'failure');
  assert.deepEqual(result.failed_jobs, ['full', 'record'], 'the failed jobs are named from the run the retry read');
  assert.equal(gh.calls.filter(args => args[1] === runPath).length, 2,
    'exactly two reads, both of the same by-id path');
  assert.equal(dispatchCalls(gh.calls).length, 0, 'the retry only reads and never dispatches');
  assert.deepEqual(clock.waits, [1000], 'only the retry wait is taken');
  // The recorder turns that same record into the one verdict line and exits zero.
  const entry = await observeEntry({
    env: { E2E_RUN_URL: createdUrl, E2E_RECEIPT: 'created' },
    reads: [notFoundError(), runState('completed', 'failure')], jobs,
  });
  assert.equal(entry.code, 0);
  assert.equal(entry.output, 'outcome=failed\n');
  assert.equal(entry.summary, `E2E gate failed: ${createdUrl} concluded failure;`
    + ' failed job(s): full, record.\n');
});
