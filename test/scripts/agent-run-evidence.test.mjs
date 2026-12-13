import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  CHAT_RUN_CURSOR, CHAT_RUN_ID, CHILD_EVIDENCE_RECORD_TYPE, READ_AGENT_ACTIONS,
  RUN_CHILDREN_EXITS, RUN_EVIDENCE_EXITS, RUN_EVIDENCE_FAMILY, RUN_EVIDENCE_RECORD_TYPE,
  agentVerifyCommand, chatRunId, childEvidenceSummary, readAgentRunAction, readAgentRunCursor,
  readAgentRunRequest, readChildEvidenceLog, readRefusal, readRunEvidenceLog, runEvidenceRefusal,
  runEvidenceSummary, validateChildEvidenceRecord, validateRunEvidenceRecord,
} from '../../scripts/lib/agent-run-evidence.mjs';

// Issue #463: the `read-agent-run` reader and the one launcher admission that
// registers it. Issue #481 adds the operation's second action: the same family,
// the same task role and the same log group, with the child-evidence record and
// its one optional cursor. The module half proves the three command vectors, the
// two exit-code vocabularies, the bounded log read's identity proof and its
// malformed/ambiguous/changing/wrong-type/late refusals. The launcher half runs
// the real `.github/scripts/run-one-shot-task.sh` under bash with a stub `node`
// and a stub `aws` and asserts the task definition it records really carries the
// vector.
const RUN_ID = '146d1706-56d0-438b-8a6a-1225b9c37e1e';
const CHILD_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const CHILD_CURSOR = Buffer.from(JSON.stringify({ id: CHILD_ID, parent_step_no: 1, slot: 0 }))
  .toString('base64url');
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
// Issue #481: the child action's two legal vectors — the run id, plus the opaque
// cursor only when the operator is reading a page after the first.
const childDefinition = ({ cursor, command } = {}) => definition({
  command: command ?? ['node', 'dist/agent-verify.js', 'run-children', RUN_ID,
    ...(cursor === undefined ? [] : [cursor])],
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

// Issue #481: one child row exactly as the second record prints it (eleven
// members, no `created_at`), and one complete page. The cursor is the same opaque
// token the image prints: base64url of the canonical `{id, parent_step_no, slot}`
// key, which the reader only shape-checks.
const child = (overrides = {}) => ({
  adopted_at: null,
  checkpoint_ns: `pending:${CHILD_ID}`,
  error_code: null,
  id: CHILD_ID,
  parent_step_no: 1,
  result: { items: ['linen shirt'] },
  result_truncated: false,
  slot: 0,
  specialist: 'wardrobe_scout',
  status: 'succeeded',
  tool_call_id: 'call-1',
  ...overrides,
});
const childRecord = (overrides = {}) => ({
  children: [child()],
  next_cursor: null,
  record_type: CHILD_EVIDENCE_RECORD_TYPE,
  run_id: RUN_ID,
  schema_version: 1,
  truncated: false,
  ...overrides,
});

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

test('the read action and cursor are one dispatch triple with one named default', () => {
  assert.deepEqual(READ_AGENT_ACTIONS, ['run-evidence', 'run-children']);
  // The empty action is the delivered default, so an existing dispatch keeps its
  // exact vector; only the two action names are admitted.
  assert.equal(readAgentRunAction({}), 'run-evidence');
  assert.equal(readAgentRunAction({ READ_ACTION: 'run-children' }), 'run-children');
  for (const value of ['run', 'RUN-EVIDENCE', 'run_children', ' run-evidence', 1]) {
    assert.throws(() => readAgentRunAction({ READ_ACTION: value }), /Invalid read-agent-run action/, String(value));
  }
  // The cursor is one opaque token over [A-Za-z0-9_-]{1,512} and nothing else.
  assert.equal(readAgentRunCursor({}), undefined);
  assert.equal(readAgentRunCursor({ CHAT_RUN_CURSOR: '' }), undefined);
  assert.equal(readAgentRunCursor({ CHAT_RUN_CURSOR: CHILD_CURSOR }), CHILD_CURSOR);
  assert.ok(CHAT_RUN_CURSOR.test(CHILD_CURSOR));
  for (const value of ['has space', 'has/slash', 'has+plus', 'has=pad', 'x'.repeat(513), ' ']) {
    assert.throws(() => readAgentRunCursor({ CHAT_RUN_CURSOR: value }),
      /read-agent-run requires CHAT_RUN_CURSOR as an opaque/, String(value));
    assert.equal(CHAT_RUN_CURSOR.test(value), false, String(value));
  }
  // The triple: both actions need the run id, and only `run-children` may carry a
  // cursor (with or without one).
  assert.deepEqual(readAgentRunRequest({ CHAT_RUN_ID: RUN_ID }),
    { action: 'run-evidence', runId: RUN_ID });
  assert.deepEqual(readAgentRunRequest({ CHAT_RUN_ID: RUN_ID, READ_ACTION: 'run-children' }),
    { action: 'run-children', runId: RUN_ID });
  assert.deepEqual(readAgentRunRequest({ CHAT_RUN_ID: RUN_ID, READ_ACTION: 'run-children',
    CHAT_RUN_CURSOR: CHILD_CURSOR }), { action: 'run-children', runId: RUN_ID, cursor: CHILD_CURSOR });
  assert.throws(() => readAgentRunRequest({ CHAT_RUN_ID: RUN_ID, READ_ACTION: 'run-evidence',
    CHAT_RUN_CURSOR: CHILD_CURSOR }), /Only the run-children action takes a read-agent-run cursor/);
  assert.throws(() => readAgentRunRequest({ CHAT_RUN_ID: RUN_ID, READ_ACTION: 'run-children',
    CHAT_RUN_CURSOR: 'bad cursor' }), /CHAT_RUN_CURSOR as an opaque/);
  assert.throws(() => readAgentRunRequest({ READ_ACTION: 'run-children' }),
    /read-agent-run requires CHAT_RUN_ID/);
});

test('the three agent-verify command vectors are exact and no fourth exists', () => {
  const schema = agentVerifyCommand({ INFRA_OPERATION: 'deploy-agent' });
  assert.deepEqual(schema, ['node', 'dist/agent-verify.js', 'schema-journal']);
  assert.ok(Object.isFrozen(schema));
  const evidence = agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: RUN_ID });
  assert.deepEqual(evidence, ['node', 'dist/agent-verify.js', 'run-evidence', RUN_ID]);
  assert.ok(Object.isFrozen(evidence));
  const children = agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: RUN_ID,
    READ_ACTION: 'run-children' });
  assert.deepEqual(children, ['node', 'dist/agent-verify.js', 'run-children', RUN_ID]);
  assert.ok(Object.isFrozen(children));
  const paged = agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: RUN_ID,
    READ_ACTION: 'run-children', CHAT_RUN_CURSOR: CHILD_CURSOR });
  assert.deepEqual(paged, ['node', 'dist/agent-verify.js', 'run-children', RUN_ID, CHILD_CURSOR]);
  assert.ok(Object.isFrozen(paged));
  // A read-agent-run builder without its one run id, with an unadmitted action or
  // with a cursor on the wrong action is refused, and no other operation has a
  // vector at all.
  assert.throws(() => agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: '' }),
    /read-agent-run requires CHAT_RUN_ID/);
  assert.throws(() => agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: RUN_ID,
    READ_ACTION: 'run' }), /Invalid read-agent-run action/);
  assert.throws(() => agentVerifyCommand({ INFRA_OPERATION: 'read-agent-run', CHAT_RUN_ID: RUN_ID,
    CHAT_RUN_CURSOR: CHILD_CURSOR }), /Only the run-children action takes a read-agent-run cursor/);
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
  // Issue #481: the child action's table has no page-over-bound or record-over-bound
  // exit — its bounds cut — so 4 and 5 there are the residual failed read.
  assert.deepEqual(RUN_CHILDREN_EXITS, [
    { exit: 1, reason: 'reader-failed' }, { exit: 2, reason: 'reader-arguments-refused' },
    { exit: 3, reason: 'run-not-found' },
  ]);
  for (const row of RUN_CHILDREN_EXITS) assert.equal(readRefusal('run-children', row.exit), row.reason);
  for (const exit of [0, 4, 5, 6, undefined]) {
    assert.equal(readRefusal('run-children', exit), 'reader-failed', String(exit));
  }
  // The delivered action keeps its five-row table through the same dispatcher.
  for (const row of RUN_EVIDENCE_EXITS) assert.equal(readRefusal('run-evidence', row.exit), row.reason);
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

test('the child record validator enforces the exact members and the page rules', () => {
  validateChildEvidenceRecord(childRecord(), RUN_ID);
  // The summary line names the run, the page, its statuses and the cursor decision.
  assert.equal(childEvidenceSummary(childRecord()),
    `Child evidence ${RUN_ID}: children=1 statuses=succeeded=1 truncated=false next_page=no`);
  const paged = childRecord({ next_cursor: CHILD_CURSOR, truncated: true });
  validateChildEvidenceRecord(paged, RUN_ID);
  assert.equal(childEvidenceSummary(paged),
    `Child evidence ${RUN_ID}: children=1 statuses=succeeded=1 truncated=true next_page=yes`);
  // A full page with more rows is not `truncated` but still names the cursor.
  validateChildEvidenceRecord(childRecord({ next_cursor: CHILD_CURSOR }), RUN_ID);
  // Every child status the image writes is admitted; the four are the closed set.
  for (const status of ['running', 'succeeded', 'failed', 'adopted']) {
    validateChildEvidenceRecord(childRecord({ children: [child({ status })] }), RUN_ID);
  }
  // An empty last page is the one legal empty record.
  validateChildEvidenceRecord(childRecord({ children: [] }), RUN_ID);
  // The dispatched run id is the record's run id.
  assert.throws(() => validateChildEvidenceRecord(childRecord(), '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b'),
    /names run .* not the dispatched/);
  const longResult = 'x'.repeat(5000);
  const second = child({ id: '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b', slot: 1 });
  for (const [label, broken, pattern] of [
    ['schema version', childRecord({ schema_version: 2 }), /Unknown anywear_agent_child_evidence schema/],
    ['record type', childRecord({ record_type: 'anywear_agent_run_evidence' }), /Invalid child evidence record fields|Unknown/],
    ['extra member', { ...childRecord(), extra: true }, /Invalid child evidence record fields/],
    ['missing member', (() => { const r = childRecord(); delete r.truncated; return r; })(),
      /Invalid child evidence record fields/],
    ['children over the page', childRecord({ children: Array.from({ length: 51 }, (unused, index) =>
      child({ id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, slot: index })) }),
    /at most 50/],
    ['a child extra member', childRecord({ children: [{ ...child(), created_at: '2026-12-10T20:49:02.114Z' }] }),
      /Invalid child evidence child 0 fields/],
    ['a child missing member', childRecord({ children: (() => { const c = child(); delete c.result; return [c]; })() }),
      /Invalid child evidence child 0 fields/],
    ['a non-uuid child id', childRecord({ children: [child({ id: 'not-a-uuid' })] }), /child 0 id/],
    ['an unknown status', childRecord({ children: [child({ status: 'pending' })] }), /Invalid child evidence status/],
    ['an empty error code', childRecord({ children: [child({ status: 'failed', error_code: '' })] }),
      /Invalid child evidence error_code/],
    ['an empty checkpoint namespace', childRecord({ children: [child({ checkpoint_ns: '' })] }),
      /Invalid child evidence checkpoint_ns/],
    ['a second-precision adopted_at', childRecord({ children: [child({ status: 'adopted',
      adopted_at: '2026-12-10T20:49:02Z' })] }), /adopted_at/],
    ['a non-integer slot', childRecord({ children: [child({ slot: 1.5 })] }), /Invalid child evidence slot/],
    ['an over-bound result without the flag', childRecord({ children: [child({ result: longResult })] }),
      /over-bound result without result_truncated/],
    ['a truncated flag on a whole value', childRecord({ children: [child({ result: { items: [] },
      result_truncated: true })] }), /marks an unbounded result as truncated/],
    ['a truncated string over the cap', childRecord({ children: [child({ result: `${'x'.repeat(5000)}`,
      result_truncated: true })] }), /marks an unbounded result as truncated/],
    ['truncated without a cursor', childRecord({ truncated: true }), /truncated without a next cursor/],
    ['truncated with no rows', childRecord({ children: [], truncated: true, next_cursor: CHILD_CURSOR }),
      /truncated an empty page/],
    ['a malformed cursor', childRecord({ next_cursor: 'has space' }), /Invalid child evidence next cursor/],
    ['an oversized cursor', childRecord({ next_cursor: 'x'.repeat(513) }), /Invalid child evidence next cursor/],
    ['a repeated row', childRecord({ children: [child(), child()] }), /repeats one child row/],
    ['rows out of key order', childRecord({ children: [child({ slot: 1 }),
      child({ id: '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b', slot: 0 })] }),
      /strictly increasing key order/],
    // A result exactly at the 4096-byte cap is carried whole and unflagged.
    ['an unpaired surrogate', childRecord({ children: [child({ result: '\ud800' })] }),
      /Invalid child evidence result/],
  ]) {
    assert.throws(() => validateChildEvidenceRecord(broken, RUN_ID), pattern, label);
  }
  // The cap is measured on the canonical form: 4096 bytes fits without the flag,
  // and the image's own truncation is a string at or under that cap.
  const exact = 'x'.repeat(4094); // two quotes bring the canonical string to 4096
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), 4096);
  validateChildEvidenceRecord(childRecord({ children: [child({ result: exact })] }), RUN_ID);
  validateChildEvidenceRecord(childRecord({ children: [child({ result: exact, result_truncated: true })] }), RUN_ID);
  // The second child keeps the page ordered and distinct.
  validateChildEvidenceRecord(childRecord({ children: [child(), second], next_cursor: CHILD_CURSOR }), RUN_ID);
});

test('the child log reader proves its exact command and refuses the other record type', async () => {
  const readChild = (io, definition = childDefinition(), options = {}) =>
    readChildEvidenceLog(io, task(), definition, { chatRunId: RUN_ID, ...options });
  // Two complete matching scans are required, exactly as for the wire record.
  const io = logIo([[JSON.stringify(childRecord())], [JSON.stringify(childRecord())]]);
  const observed = await readChild(io);
  assert.equal(observed.record_type, CHILD_EVIDENCE_RECORD_TYPE);
  assert.equal(io.sleeps, 1, 'the second scan is separated by one bounded wait');
  const stream = io.calls.find((call) => call[0] === 'logs');
  assert.deepEqual(stream, ['logs', 'get-log-events', '--log-group-name', '/anywear/beta/one-shot',
    '--log-stream-name', `${RUN_EVIDENCE_FAMILY}/OneShot/${TASK_ID}`, '--start-from-head', '--limit', '1000']);
  // The paged vector carries the cursor as its last argument and nothing else.
  const paged = logIo([[JSON.stringify(childRecord({ next_cursor: CHILD_CURSOR }))],
    [JSON.stringify(childRecord({ next_cursor: CHILD_CURSOR }))]]);
  await readChild(paged, childDefinition({ cursor: CHILD_CURSOR }), { cursor: CHILD_CURSOR });
  // The other record type in the stream is a contradiction, not a record to skip.
  const wrongType = logIo([[JSON.stringify(record())]]);
  await assert.rejects(readChild(wrongType),
    /reader-evidence-unavailable: Child-evidence log evidence names anywear_agent_run_evidence/);
  await assert.rejects(readRunEvidenceLog(logIo([[JSON.stringify(childRecord())], [JSON.stringify(childRecord())]]),
    task(), definition(), { chatRunId: RUN_ID }),
  /reader-evidence-unavailable: Run-evidence log evidence names anywear_agent_child_evidence/);
  // A malformed child record (an extra member) fails closed and prints nothing.
  await assert.rejects(readChild(logIo([[JSON.stringify({ ...childRecord(), extra: true })]])),
    /reader-evidence-unavailable: Child-evidence log evidence is malformed/);
  // The child read shares the wire read's scan bounds: the 512 KiB message-byte
  // bound refuses instead of printing a partial page.
  const tooManyBytes = { sleeps: 0, async sleep() {},
    async aws() { return { events: Array.from({ length: 6 }, () => ({ message: 'x'.repeat(100 * 1024) })),
      nextForwardToken: 'forward-1' }; } };
  await assert.rejects(readChild(tooManyBytes),
    /reader-evidence-unavailable: Child-evidence log inventory exceeds the byte bound/);
  // The exact command and the dispatched cursor are proven before any log read.
  for (const [label, observedDefinition, options] of [
    ['the wire action\'s vector', definition(), {}],
    ['a missing cursor', childDefinition(), { cursor: CHILD_CURSOR }],
    ['a second cursor', childDefinition({ cursor: `${CHILD_CURSOR}x` }), { cursor: CHILD_CURSOR }],
    ['a cursor on the wire action', definition({ command: ['node', 'dist/agent-verify.js', 'run-evidence', RUN_ID] }),
      { cursor: CHILD_CURSOR }],
  ]) {
    const refused = logIo([[JSON.stringify(childRecord())]]);
    await assert.rejects(readChild(refused, observedDefinition, options),
      /reader-evidence-unavailable: Exact stopped run-children task\/log destination is unproven/, label);
    assert.equal(refused.calls.length, 0, `${label}: no log is read`);
  }
  // A wire read never accepts the child vector either.
  await assert.rejects(readRunEvidenceLog(logIo([[JSON.stringify(record())]]), task(),
    childDefinition(), { chatRunId: RUN_ID }),
  /reader-evidence-unavailable: Exact stopped run-evidence task\/log destination is unproven/);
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

function launch(surface, action, payload, cursor, role = 'agent-verify') {
  const args = [scriptPath, 'beta', role, LAUNCHER_DIGEST, LAUNCHER_COMMIT];
  if (action !== undefined) args.push(action);
  if (payload !== undefined) args.push(payload);
  if (cursor !== undefined) args.push(cursor);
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
    // Issue #481: the child action's two vectors — the run id alone on the first
    // page, and the same vector plus the one opaque cursor on a later page.
    const children = launch(surface, 'run-children', RUN_ID);
    assert.equal(children.status, 0, children.stderr);
    const firstPage = JSON.parse(readFileSync(surface.recordedInput, 'utf8'));
    assert.equal(firstPage.family, RUN_EVIDENCE_FAMILY);
    assert.deepEqual(firstPage.containerDefinitions[0].command,
      ['node', 'dist/agent-verify.js', 'run-children', RUN_ID]);
    const paged = launch(surface, 'run-children', RUN_ID, CHILD_CURSOR);
    assert.equal(paged.status, 0, paged.stderr);
    const nextPage = JSON.parse(readFileSync(surface.recordedInput, 'utf8'));
    assert.deepEqual(nextPage.containerDefinitions[0].command,
      ['node', 'dist/agent-verify.js', 'run-children', RUN_ID, CHILD_CURSOR]);
    // The one-shot environment stays exactly the four agent values in every
    // action: the run id and the cursor are command arguments, never environment
    // entries.
    assert.deepEqual(nextPage.containerDefinitions[0].environment, [
      { name: 'STAGE', value: 'beta' },
      { name: 'AWS_REGION', value: 'ap-east-1' },
      { name: 'AGENT_COMMIT_SHA', value: LAUNCHER_COMMIT },
      { name: 'AGENT_DB_SECRET_ARN', value: STACK_OUTPUTS.AgentDatabaseSecretArn },
    ]);
    assert.equal(JSON.stringify(nextPage.containerDefinitions[0].environment).includes(CHILD_CURSOR), false);
  } finally {
    rmSync(surface.directory, { recursive: true, force: true });
  }
});

test('the launcher refuses an unadmitted agent-verify action or payload before any task', () => {
  const surface = launcherSurface();
  try {
    for (const [label, action, payload, cursor] of [
      ['a run-evidence action with no run id', 'run-evidence', undefined],
      ['a schema-journal action with a payload', 'schema-journal', RUN_ID],
      ['a schema-journal action with a cursor', 'schema-journal', undefined, CHILD_CURSOR],
      ['an unadmitted action', 'run', undefined],
      ['a non-UUID run id', 'run-evidence', 'not-a-uuid'],
      ['an uppercase run id', 'run-evidence', RUN_ID.toUpperCase()],
      ['a truncated run id', 'run-evidence', RUN_ID.slice(0, -1)],
      ['a missing action', '', undefined],
      ['run-evidence with a cursor', 'run-evidence', RUN_ID, CHILD_CURSOR],
      ['run-children with no run id', 'run-children', undefined, CHILD_CURSOR],
      ['run-children with a malformed cursor', 'run-children', RUN_ID, 'has space'],
      ['run-children with an oversized cursor', 'run-children', RUN_ID, 'x'.repeat(513)],
      ['run-children with an unadmitted cursor charset', 'run-children', RUN_ID, `${CHILD_CURSOR}=`],
    ]) {
      const result = launch(surface, action, payload, cursor);
      assert.equal(result.status, 2, `${label}: ${(result.stderr ?? '').trim()}`);
      assert.equal(existsSync(surface.recordedInput), false, `${label}: nothing may be registered`);
    }
    // No other agent role takes a cursor at all, before any stack read. The two
    // empty positionals keep the cursor in the seventh slot.
    const wrongRole = launch(surface, '', '', CHILD_CURSOR, 'agent-bootstrap');
    assert.equal(wrongRole.status, 2, (wrongRole.stderr ?? '').trim());
    assert.match(wrongRole.stderr, /Only agent-verify takes a cursor/);
    assert.equal(existsSync(surface.recordedInput), false, 'nothing may be registered');
  } finally {
    rmSync(surface.directory, { recursive: true, force: true });
  }
});
