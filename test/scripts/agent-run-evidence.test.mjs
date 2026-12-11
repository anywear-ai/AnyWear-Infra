import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  CHAT_RUN_ID, RUN_EVIDENCE_EXITS, RUN_EVIDENCE_FAMILY, RUN_EVIDENCE_RECORD_TYPE,
  agentVerifyCommand, chatRunId, readRunEvidenceLog, runEvidenceRefusal, runEvidenceSummary,
  validateRunEvidenceRecord,
} from '../../scripts/lib/agent-run-evidence.mjs';

// Issue #463: the `read-agent-run` reader and the one launcher admission that
// registers it. The module half proves the two command vectors, the exit-code
// vocabulary, the bounded log read's identity proof and its malformed/ambiguous/
// changing/late refusals. The launcher half runs the real
// `.github/scripts/run-one-shot-task.sh` under bash with a stub `node` and a stub
// `aws` and asserts the task definition it records really carries the vector.
const RUN_ID = '146d1706-56d0-438b-8a6a-1225b9c37e1e';
const TASK_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const DEFINITION_ARN = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:7';

const task = (overrides = {}) => ({
  taskArn: `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${TASK_ID}`,
  clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear',
  lastStatus: 'STOPPED',
  taskDefinitionArn: DEFINITION_ARN,
  ...overrides,
});

const definition = ({ command, options, family, taskDefinitionArn } = {}) => ({
  taskDefinitionArn: taskDefinitionArn ?? DEFINITION_ARN,
  family: family ?? RUN_EVIDENCE_FAMILY,
  containerDefinitions: [{
    name: 'OneShot',
    command: command ?? ['node', 'dist/agent-verify.js', 'run-evidence', RUN_ID],
    logConfiguration: {
      logDriver: 'awslogs',
      options: options ?? {
        'awslogs-group': '/anywear/beta/one-shot',
        'awslogs-region': 'ap-east-1',
        'awslogs-stream-prefix': RUN_EVIDENCE_FAMILY,
      },
    },
  }],
});

const event = (seq, kind, payload) => ({
  child_run_id: null, created_at: '2026-12-10T20:49:02.114Z', kind, payload, seq,
});

const record = (overrides = {}) => {
  const events = [event(12, 'start', { type: 'start' }), event(13, 'text-start', { id: 't1', type: 'text-start' }),
    event(15, 'finish', { type: 'finish' })];
  return {
    event_counts: { finish: 1, start: 1, 'text-start': 1 },
    event_total: 3,
    events,
    finish: { present: true, seqs: [15] },
    last_seq: 15,
    record_type: RUN_EVIDENCE_RECORD_TYPE,
    run: { attempt: 7, error_code: null, execution_token: 4, lease_expires_at: null, lease_owner: null,
      status: 'succeeded', stop_reason: 'completed', terminal: true,
      updated_at: '2026-12-10T20:49:07.882Z' },
    run_id: RUN_ID,
    schema_version: 1,
    ...overrides,
  };
};

// A fake `logs get-log-events` surface: one array of messages per complete scan.
// Each complete scan is two pages, the second closing the forward token, which is
// exactly the pagination loop the real reader walks.
function logIo(scans) {
  let scan = 0;
  let current;
  const calls = [];
  const io = {
    calls,
    sleeps: 0,
    async sleep(ms) { io.sleeps += 1; calls.push(['sleep', ms]); },
    async aws(args) {
      calls.push([...args]);
      if (!current) current = { messages: scans[Math.min(scan, scans.length - 1)] };
      const tokenAt = args.indexOf('--next-token');
      if (tokenAt < 0) {
        return { events: current.messages.map((message) => ({ message })), nextForwardToken: 'forward-1' };
      }
      scan += 1;
      current = undefined;
      return { events: [], nextForwardToken: args[tokenAt + 1] };
    },
  };
  return io;
}

test('the chat run id is one canonical lowercase UUID and nothing else', () => {
  assert.equal(chatRunId({ CHAT_RUN_ID: RUN_ID }), RUN_ID);
  assert.ok(CHAT_RUN_ID.test(RUN_ID));
  for (const value of [undefined, '', RUN_ID.toUpperCase(), RUN_ID.slice(0, -1), `${RUN_ID} `, 'not-a-uuid',
    RUN_ID.replaceAll('-', '')]) {
    assert.throws(() => chatRunId({ CHAT_RUN_ID: value }), /read-agent-run requires CHAT_RUN_ID/, String(value));
    assert.equal(CHAT_RUN_ID.test(value ?? ''), false);
  }
});

test('the two agent-verify command vectors are exact and no third exists', () => {
  const schema = agentVerifyCommand({ INFRA_OPERATION: 'deploy-agent' });
  assert.deepEqual(schema, ['node', 'dist/agent-verify.js', 'schema-journal']);
  assert.ok(Object.isFrozen(schema));
  const evidence = agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: RUN_ID });
  assert.deepEqual(evidence, ['node', 'dist/agent-verify.js', 'run-evidence', RUN_ID]);
  assert.ok(Object.isFrozen(evidence));
  // A read-agent-run builder without its one run id is refused, and no other
  // operation has a vector at all.
  assert.throws(() => agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: '' }),
    /read-agent-run requires CHAT_RUN_ID/);
  for (const operation of ['migrate', 'deploy-runtime', 'state', 'publish-client', undefined]) {
    assert.throws(() => agentVerifyCommand({ INFRA_OPERATION: operation }),
      /Only deploy-agent and read-agent-run register an agent-verify command/, String(operation));
  }
});

test('the task exit codes map onto the reader refusal vocabulary', () => {
  assert.deepEqual(RUN_EVIDENCE_EXITS, [
    { exit: 1, reason: 'reader-failed' }, { exit: 2, reason: 'reader-arguments-refused' },
    { exit: 3, reason: 'run-not-found' }, { exit: 4, reason: 'page-over-bound' },
    { exit: 5, reason: 'record-over-bound' },
  ]);
  for (const row of RUN_EVIDENCE_EXITS) assert.equal(runEvidenceRefusal(row.exit), row.reason);
  // A code outside the table is the residual failed read, never a success and
  // never a claim about the run.
  assert.equal(runEvidenceRefusal(0), 'reader-failed');
  assert.equal(runEvidenceRefusal(6), 'reader-failed');
  assert.equal(runEvidenceRefusal(undefined), 'reader-failed');
});

test('the record validator enforces the member sets and the four internal equalities', () => {
  validateRunEvidenceRecord(record(), RUN_ID);
  // The summary line names the run, the row, the page and the finish decision.
  assert.equal(runEvidenceSummary(record()),
    `Run evidence ${RUN_ID}: status=succeeded attempt=7 event_total=3 last_seq=15 finish=present@15`);
  const finishless = record({ events: [event(12, 'start', { type: 'start' })], event_total: 1,
    event_counts: { start: 1 }, finish: { present: false, seqs: [] }, last_seq: 12 });
  validateRunEvidenceRecord(finishless, RUN_ID);
  assert.match(runEvidenceSummary(finishless), /finish=absent$/);
  const empty = record({ events: [], event_total: 0, event_counts: {}, finish: { present: false, seqs: [] },
    last_seq: 0 });
  validateRunEvidenceRecord(empty, RUN_ID);
  // The dispatched run id is the record's run id.
  assert.throws(() => validateRunEvidenceRecord(record(), '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'),
    /names run .* not the dispatched/);
  // Every equality fails closed, one at a time.
  for (const [label, broken, pattern] of [
    ['event_total', record({ event_total: 2 }), /event_total differs/],
    ['event_counts kinds', record({ event_counts: { finish: 3 } }), /event_counts names kinds/],
    ['event_counts sum', record({ event_counts: { finish: 2, start: 1, 'text-start': 1 } }), /event count/],
    ['last_seq', record({ last_seq: 14 }), /last_seq is not the last event seq/],
    ['finish presence', record({ finish: { present: false, seqs: [15] } }), /finish presence disagrees/],
    ['finish seqs', record({ finish: { present: true, seqs: [] } }), /finish presence disagrees/],
    ['finish list', record({ finish: { present: true, seqs: [12] } }), /finish seqs differ from the page/],
    ['schema version', record({ schema_version: 2 }), /Unknown anywear_agent_run_evidence schema/],
    ['record type', record({ record_type: 'anywear_applied_schema' }), /Unknown anywear_agent_run_evidence schema/],
    ['extra member', { ...record(), extra: true }, /Invalid run evidence record fields/],
    ['event order', record({ events: [event(13, 'start', {}), event(12, 'finish', {})], last_seq: 12,
      event_counts: { finish: 1, start: 1 }, finish: { present: true, seqs: [12] } }), /strictly increasing seq order/],
    ['event member', record({ events: [{ ...event(12, 'start', {}), extra: 1 }], finish: { present: false, seqs: [] },
      event_counts: { start: 1 }, event_total: 1, last_seq: 12 }), /Invalid run evidence event 0 fields/],
    ['run member', record({ run: { ...record().run, extra: 1 } }), /Invalid run evidence run fields/],
    ['timestamp', record({ run: { ...record().run, updated_at: '2026-12-10T20:49:07Z' } }), /updated_at/],
  ]) {
    assert.throws(() => validateRunEvidenceRecord(broken, RUN_ID), pattern, label);
  }
});

test('the log reader returns one record only after two complete matching scans', async () => {
  const io = logIo([[JSON.stringify(record())], [JSON.stringify(record())]]);
  const observed = await readRunEvidenceLog(io, task(), definition(), { chatRunId: RUN_ID });
  assert.equal(observed.run_id, RUN_ID);
  assert.equal(io.sleeps, 1, 'the second scan is separated by one bounded wait');
  const stream = io.calls.find((call) => call[0] === 'logs');
  assert.deepEqual(stream, ['logs', 'get-log-events', '--log-group-name', '/anywear/beta/one-shot',
    '--log-stream-name', `${RUN_EVIDENCE_FAMILY}/OneShot/${TASK_ID}`, '--start-from-head', '--limit', '1000']);
  // Unrelated log lines are not evidence; the record may sit among them.
  const mixed = logIo([['agent-listening', JSON.stringify(record())], ['agent-listening', JSON.stringify(record())]]);
  assert.equal((await readRunEvidenceLog(mixed, task(), definition(), { chatRunId: RUN_ID })).run_id, RUN_ID);
});

test('the exact stopped task, family, command and log destination are proven', async () => {
  const cases = [
    ['a wrong family', task(), definition({ family: 'beta-anywear-verify' })],
    ['a wrong cluster', task({ clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/other' }), definition()],
    ['a task that is not stopped', task({ lastStatus: 'RUNNING' }), definition()],
    ['a different definition', task({ taskDefinitionArn: `${DEFINITION_ARN}8` }), definition()],
    ['a schema-journal command', task(), definition({ command: ['node', 'dist/agent-verify.js', 'schema-journal'] })],
    ['a reordered command', task(), definition({ command: ['node', 'dist/agent-verify.js', RUN_ID, 'run-evidence'] })],
    ['a command with a second run id', task(),
      definition({ command: ['node', 'dist/agent-verify.js', 'run-evidence', RUN_ID, RUN_ID] })],
    ['a wrong log group', task(), definition({ options: {
      'awslogs-group': '/anywear/beta/agent', 'awslogs-region': 'ap-east-1',
      'awslogs-stream-prefix': RUN_EVIDENCE_FAMILY } })],
    ['a wrong log region', task(), definition({ options: {
      'awslogs-group': '/anywear/beta/one-shot', 'awslogs-region': 'us-east-1',
      'awslogs-stream-prefix': RUN_EVIDENCE_FAMILY } })],
    ['a wrong stream prefix', task(), definition({ options: {
      'awslogs-group': '/anywear/beta/one-shot', 'awslogs-region': 'ap-east-1',
      'awslogs-stream-prefix': 'beta-anywear-agent-migrate' } })],
    ['a task ARN outside the cluster', task({ taskArn: `arn:aws:ecs:ap-east-1:650880818323:task/other/${TASK_ID}` }),
      definition()],
  ];
  for (const [label, observedTask, observedDefinition] of cases) {
    const io = logIo([[JSON.stringify(record())]]);
    await assert.rejects(readRunEvidenceLog(io, observedTask, observedDefinition, { chatRunId: RUN_ID }),
      /reader-evidence-unavailable: Exact stopped run-evidence task\/log destination is unproven/, label);
    assert.equal(io.calls.length, 0, `${label}: no log is read`);
  }
});

test('malformed, ambiguous and changing evidence is refused rather than returned', async () => {
  // A line that names the record type but does not parse is malformed evidence.
  const malformed = logIo([['{"record_type":"anywear_agent_run_evidence",','']]);
  await assert.rejects(readRunEvidenceLog(malformed, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable: Run-evidence log evidence is malformed/);
  // A line that parses but is not the record shape is malformed evidence too.
  const wrongShape = logIo([[JSON.stringify(record({ run: { attempt: 'seven' } }))]]);
  await assert.rejects(readRunEvidenceLog(wrongShape, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable: Run-evidence log evidence is malformed/);
  // Two individually valid but different records in one complete scan are
  // ambiguous.
  const otherRun = '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
  const ambiguous = logIo([[JSON.stringify(record()), JSON.stringify(record({ last_seq: 13,
    finish: { present: false, seqs: [] }, event_total: 2, event_counts: { start: 1, 'text-start': 1 },
    events: [event(12, 'start', {}), event(13, 'text-start', {})] }))]]);
  await assert.rejects(readRunEvidenceLog(ambiguous, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable: Run-evidence log evidence is ambiguous/);
  // A first record replaced by a different, still-valid one on the next scan is
  // changing evidence.
  const changed = logIo([[JSON.stringify(record())], [JSON.stringify(record({ last_seq: 13,
    finish: { present: false, seqs: [] }, event_total: 2, event_counts: { start: 1, 'text-start': 1 },
    events: [event(12, 'start', {}), event(13, 'text-start', {})] }))]]);
  await assert.rejects(readRunEvidenceLog(changed, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable: Run-evidence log evidence changed during readback/);
  // A record that disagrees with the dispatched run id is unusable evidence.
  const foreign = logIo([[JSON.stringify(record({ run_id: otherRun }))]]);
  await assert.rejects(readRunEvidenceLog(foreign, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable: Run-evidence log evidence is malformed/);
});

test('late ingestion exhausts the five-scan bound as reader-evidence-unavailable', async () => {
  const io = logIo([[]]);
  await assert.rejects(readRunEvidenceLog(io, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable: no complete run-evidence record was observed in five complete scans/);
  assert.equal(io.sleeps, 4, 'five complete scans are two seconds apart');
  // A record that arrives only once, with nothing to repeat it, is unconfirmed.
  const single = logIo([[JSON.stringify(record())], []]);
  await assert.rejects(readRunEvidenceLog(single, task(), definition(), { chatRunId: RUN_ID }),
    /reader-evidence-unavailable/);
  assert.equal(single.sleeps, 4);
});

test('the paged log read is bounded in pages, messages, bytes and tokens', async () => {
  // A next-token longer than 4096 characters is unproven pagination.
  const longToken = 't'.repeat(4097);
  const tokenIo = { sleeps: 0, async sleep() {}, async aws() { return { events: [], nextForwardToken: longToken }; } };
  await assert.rejects(readRunEvidenceLog(tokenIo, task(), definition(), { chatRunId: RUN_ID }),
    /pagination is unproven/);
  // More than 4096 messages in one complete scan: five pages of 1000.
  let page = 0;
  const overflow = { sleeps: 0, async sleep() {},
    async aws() { page += 1; return { events: Array.from({ length: 1000 }, () => ({ message: 'line' })),
      nextForwardToken: `forward-${page}` }; } };
  await assert.rejects(readRunEvidenceLog(overflow, task(), definition(), { chatRunId: RUN_ID }),
    /exceeds the message bound/);
  // More than 512 KiB of message bytes: six 100 KiB lines are 600 KiB.
  const tooManyBytes = { sleeps: 0, async sleep() {},
    async aws() { return { events: Array.from({ length: 6 }, () => ({ message: 'x'.repeat(100 * 1024) })),
      nextForwardToken: 'forward-1' }; } };
  await assert.rejects(readRunEvidenceLog(tooManyBytes, task(), definition(), { chatRunId: RUN_ID }),
    /exceeds the byte bound/);
});

// The launcher half. `run-one-shot-task.sh` builds its task definition with `jq`;
// the assertions below execute the real script with a stub `node` (the operation
// check) and a stub `aws` (the CloudFormation outputs, the registration and the
// stopped-task read), so the recorded `--cli-input-json` is the script's own.
const repositoryRoot = resolve(import.meta.dirname, '..', '..');
const scriptPath = join(repositoryRoot, '.github', 'scripts', 'run-one-shot-task.sh');
// CI provides `bash`. A Windows checkout can resolve `bash` to WSL, so prefer the
// Git Bash that ships with the checkout tooling when it exists.
const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const bash = process.env.BASH
  ?? (process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash');
// The vector assertions need the real `jq` the launcher uses. Ubuntu CI ships it;
// a host without it still runs the admission refusals below, which never reach jq.
const jqAvailable = spawnSync(bash, ['-c', 'command -v jq'], { encoding: 'utf8' }).status === 0;
const LAUNCHER_DIGEST = `sha256:${'a'.repeat(64)}`;
const LAUNCHER_COMMIT = 'b'.repeat(40);
const LAUNCHER_TASK_ID = 'c'.repeat(32);
const STACK_OUTPUTS = {
  ServiceRepositoryUri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/beta-anywear-service',
  EcsClusterName: 'beta-anywear',
  PrivateSubnetIds: 'subnet-1,subnet-2',
  OneShotSecurityGroupId: 'sg-oneshot',
  OneShotExecutionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
  OneShotLogGroupName: '/anywear/beta/one-shot',
  DatabaseSecretArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:db',
  DatabaseHost: 'db.example',
  DatabasePort: '5432',
  DatabaseName: 'anywear',
  WardrobeBucketName: 'bucket',
  VtoQueueUrl: 'https://sqs.example/vto',
  AutoTaggingQueueUrl: 'https://sqs.example/tag',
  AgentRepositoryUri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/anywear-agent',
  AgentSecurityGroupId: 'sg-agent',
  AgentExecutionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-agent-oneshot-execution',
  AgentDatabaseSecretArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:agent-db',
  AgentVerifyTaskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-agent-verify-task',
};

function launcherSurface() {
  const directory = mkdtempSync(join(tmpdir(), 'agent-run-evidence-'));
  const recordedInput = join(directory, 'task-definition.json');
  // The stack outputs travel in a file, not an environment value: MSYS rewrites
  // POSIX-looking strings that cross the Windows environment boundary, and a log
  // group name (`/anywear/beta/one-shot`) is one.
  const stackOutputsFile = join(directory, 'stack-outputs.json');
  writeFileSync(stackOutputsFile, JSON.stringify(
    Object.entries(STACK_OUTPUTS).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }))));
  // The operation check is a stub: this test asserts the launcher's own vector,
  // not the credential-free preflight that a separate test owns. Both stubs must be
  // executable by name: a Windows checkout ignores the mode bit, and a Linux runner
  // skips a non-executable file on PATH.
  writeFileSync(join(directory, 'node'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(directory, 'aws'), `#!/bin/bash
set -euo pipefail
case "$1 $2" in
  "cloudformation describe-stacks")
    cat "$STACK_OUTPUTS_FILE"
    ;;
  "ecs register-task-definition")
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--cli-input-json" ]]; then printf '%s' "$2" > "$RECORDED_INPUT"; fi
      shift
    done
    printf 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:7'
    ;;
  "ecs run-task")
    printf 'arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/%s' "$TASK_ID"
    ;;
  "ecs wait")
    exit 0
    ;;
  "ecs describe-tasks")
    printf '{"tasks":[{"containers":[{"name":"OneShot","exitCode":0}],"stoppedReason":"Essential container in task exited"}]}'
    ;;
  "ecs deregister-task-definition")
    printf 'INACTIVE'
    ;;
  *)
    echo "unexpected aws call: $*" >&2
    exit 1
    ;;
esac
`, { mode: 0o755 });
  return { directory, recordedInput, stackOutputsFile };
}

function launch(surface, action, payload) {
  const args = [scriptPath, 'beta', 'agent-verify', LAUNCHER_DIGEST, LAUNCHER_COMMIT];
  if (action !== undefined) args.push(action);
  if (payload !== undefined) args.push(payload);
  return spawnSync(bash, args, {
    encoding: 'utf8',
    env: { ...process.env,
      PATH: `${surface.directory}${delimiter}${process.env.PATH}`,
      AWS_REGION: 'ap-east-1', GITHUB_RUN_ID: '12345',
      STACK_OUTPUTS_FILE: surface.stackOutputsFile, TASK_ID: LAUNCHER_TASK_ID,
      RECORDED_INPUT: surface.recordedInput },
  });
}

test('the launcher registers the exact agent-verify command vectors', {
  skip: jqAvailable ? false : 'jq is not installed on this host; CI (ubuntu-latest) ships the jq the launcher uses',
}, () => {
  const surface = launcherSurface();
  try {
    const evidence = launch(surface, 'run-evidence', RUN_ID);
    assert.equal(evidence.status, 0, evidence.stderr);
    const observed = JSON.parse(readFileSync(surface.recordedInput, 'utf8'));
    assert.equal(observed.family, RUN_EVIDENCE_FAMILY);
    assert.equal(observed.taskRoleArn, 'arn:aws:iam::650880818323:role/beta-anywear-agent-verify-task');
    assert.equal(observed.executionRoleArn, 'arn:aws:iam::650880818323:role/beta-anywear-agent-oneshot-execution');
    assert.deepEqual(observed.containerDefinitions[0].command,
      ['node', 'dist/agent-verify.js', 'run-evidence', RUN_ID]);
    // The one-shot environment stays exactly the four agent values: the run id is a
    // command argument and never a fifth environment value.
    assert.deepEqual(observed.containerDefinitions[0].environment, [
      { name: 'STAGE', value: 'beta' },
      { name: 'AWS_REGION', value: 'ap-east-1' },
      { name: 'AGENT_COMMIT_SHA', value: LAUNCHER_COMMIT },
      { name: 'AGENT_DB_SECRET_ARN', value: STACK_OUTPUTS.AgentDatabaseSecretArn },
    ]);
    assert.equal(JSON.stringify(observed.containerDefinitions[0].environment).includes(RUN_ID), false);
    // The old probe keeps its unchanged vector.
    const schema = launch(surface, 'schema-journal');
    assert.equal(schema.status, 0, schema.stderr);
    const unchanged = JSON.parse(readFileSync(surface.recordedInput, 'utf8'));
    assert.deepEqual(unchanged.containerDefinitions[0].command,
      ['node', 'dist/agent-verify.js', 'schema-journal']);
  } finally {
    rmSync(surface.directory, { recursive: true, force: true });
  }
});

test('the launcher refuses an unadmitted agent-verify action or payload before any task', () => {
  const surface = launcherSurface();
  try {
    for (const [label, action, payload] of [
      ['a run-evidence action with no run id', 'run-evidence', undefined],
      ['a schema-journal action with a payload', 'schema-journal', RUN_ID],
      ['an unadmitted action', 'run', undefined],
      ['a non-UUID run id', 'run-evidence', 'not-a-uuid'],
      ['an uppercase run id', 'run-evidence', RUN_ID.toUpperCase()],
      ['a truncated run id', 'run-evidence', RUN_ID.slice(0, -1)],
      ['a missing action', '', undefined],
    ]) {
      const result = launch(surface, action, payload);
      assert.equal(result.status, 2, `${label}: ${(result.stderr ?? '').trim()}`);
      assert.equal(existsSync(surface.recordedInput), false, `${label}: nothing may be registered`);
    }
  } finally {
    rmSync(surface.directory, { recursive: true, force: true });
  }
});
