import { canonicalJson, exact, integer, matches, parseJson } from './json-contract.mjs';

// The `read-agent-run` reader (Issue #463, second action Issue #481).
//
// The sealed AnyWear-Agent image prints exactly one canonical-JSON record line
// for the read an operator names:
//
//   node dist/agent-verify.js run-evidence <chat run uuid>
//   node dist/agent-verify.js run-children <chat run uuid> [<cursor>]
//
// This module owns the pieces Infra needs to launch and read those lines back:
// the action/cursor inputs of the one operation, the exact command vector per
// admitted action and the bounded read of the authenticated stopped task's own
// CloudWatch stream. It is the same shape `lifecycle-status.mjs` and
// `schema-gate.mjs` already use for their two readers: one proven task identity,
// a bounded paged scan, and two complete matching scans before the record is
// trusted. The two record types share that scan; only the validator and the
// expected command differ.
//
// The record's member sets are exact, the way `anywear_applied_schema`'s are. The
// `anywear_agent_run_evidence` record has top-level 9 members, `run` 9, `finish`
// 2 and each event 5. The `anywear_agent_child_evidence` record has top-level 6
// members and 11 per child. The internal equalities are checked here, so a record
// that parses but disagrees with itself is refused rather than printed as
// evidence.
export const CHAT_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const RUN_EVIDENCE_RECORD_TYPE = 'anywear_agent_run_evidence';
export const RUN_EVIDENCE_RECORD_VERSION = 1;
// Issue #481: the second record type the same operation prints. It reads
// `chat.child_runs` only, so a run whose journal page is over the bound still
// yields every child.
export const CHILD_EVIDENCE_RECORD_TYPE = 'anywear_agent_child_evidence';
export const CHILD_EVIDENCE_RECORD_VERSION = 1;

// The one family and the one entry point both actions share. The stopped task's
// identity, its log destination and its command are all proven before a log read.
export const RUN_EVIDENCE_FAMILY = 'beta-anywear-agent-verify';
const READ_AGENT_ENTRY_POINT = 'dist/agent-verify.js';

// The one operation's action set. `run-evidence` is the delivered default, so an
// existing dispatch that names no action keeps its exact command; `run-children`
// is the operator's subtask read and is the only action that takes a cursor.
export const RUN_EVIDENCE_ACTION = 'run-evidence';
export const RUN_CHILDREN_ACTION = 'run-children';
export const READ_AGENT_ACTIONS = Object.freeze([RUN_EVIDENCE_ACTION, RUN_CHILDREN_ACTION]);
// The cursor is one opaque argv token: the previous page's `next_cursor` is passed
// back unchanged, so the shape is the only thing Infra can and may check.
export const CHAT_RUN_CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

// The bounded log read: 16 pages x 1000 events, 4096 messages, 512 KiB of message
// bytes, five complete scans two seconds apart, and a next-token no longer than
// 4096 characters. The child action reads the same stream under the same bounds.
export const RUN_EVIDENCE_PAGE_LIMIT = 1000;
export const RUN_EVIDENCE_MAX_PAGES = 16;
export const RUN_EVIDENCE_MAX_MESSAGES = 4096;
export const RUN_EVIDENCE_MAX_MESSAGE_BYTES = 512 * 1024;
export const RUN_EVIDENCE_MAX_ATTEMPTS = 5;
export const RUN_EVIDENCE_RETRY_MS = 2000;
export const RUN_EVIDENCE_TOKEN_LIMIT = 4096;

// The child record's own page/result bounds. They are the image's (page 50,
// result 4096 canonical UTF-8 bytes); the reader checks them so a record that
// names a wider page or an unbounded result is never printed as evidence.
export const CHILD_EVIDENCE_PAGE_LIMIT = 50;
export const CHILD_EVIDENCE_RESULT_LIMIT = 4096;

const ONE_SHOT_ACCOUNT = '650880818323';
const ONE_SHOT_CLUSTER = 'beta-anywear';
const ONE_SHOT_LOG_GROUP = '/anywear/beta/one-shot';
const ONE_SHOT_REGION = 'ap-east-1';

// One row per exit-coded refusal of the agent's own reader, in exit order. The
// numbers are the AnyWear-Agent binary's, not the sibling Service `verify` code's:
// exit 3 is `run-not-found` here and the residual `reader-failed` there. Every
// non-zero exit is a hard refusal and no log is read on that path, so the code
// alone carries the class.
export const RUN_EVIDENCE_EXITS = Object.freeze([
  Object.freeze({ exit: 1, reason: 'reader-failed' }),
  Object.freeze({ exit: 2, reason: 'reader-arguments-refused' }),
  Object.freeze({ exit: 3, reason: 'run-not-found' }),
  Object.freeze({ exit: 4, reason: 'page-over-bound' }),
  Object.freeze({ exit: 5, reason: 'record-over-bound' }),
]);
// Issue #481: `run-children` has no page-over-bound or record-over-bound exit —
// its bounds cut instead of refusing — so 4 and 5 are unexpected there and fall
// through to the residual failed read. Anything outside either table is
// `reader-failed` too: never a success and never a claim about the run.
export const RUN_CHILDREN_EXITS = Object.freeze([
  Object.freeze({ exit: 1, reason: 'reader-failed' }),
  Object.freeze({ exit: 2, reason: 'reader-arguments-refused' }),
  Object.freeze({ exit: 3, reason: 'run-not-found' }),
]);

/** The Infra refusal one non-zero agent-verify exit maps to, per admitted action. */
export function readRefusal(action, exitCode) {
  const table = action === RUN_CHILDREN_ACTION ? RUN_CHILDREN_EXITS : RUN_EVIDENCE_EXITS;
  return table.find((row) => row.exit === exitCode)?.reason ?? 'reader-failed';
}

/** The Infra refusal one non-zero `agent-verify run-evidence` exit maps to. */
export function runEvidenceRefusal(exitCode) {
  return readRefusal(RUN_EVIDENCE_ACTION, exitCode);
}

/**
 * The one chat run id a dispatch names, or a named refusal.
 *
 * `CHAT_RUN_ID` reaches the task as the command argument, never as an environment
 * value: the agent one-shot environment stays exactly `STAGE`, `AWS_REGION`,
 * `AGENT_COMMIT_SHA` and `AGENT_DB_SECRET_ARN`.
 */
export function chatRunId(env = process.env) {
  const value = env.CHAT_RUN_ID ?? '';
  if (typeof value !== 'string' || !CHAT_RUN_ID.test(value)) {
    throw new Error('read-agent-run requires CHAT_RUN_ID as a canonical lowercase UUID');
  }
  return value;
}

/**
 * The read action one dispatch selects.
 *
 * An empty input is the delivered `run-evidence` default, so an existing dispatch
 * keeps its exact command vector; `run-children` is the second action. Any other
 * value is refused before a task is registered.
 */
export function readAgentRunAction(env = process.env) {
  const value = env.READ_ACTION ?? '';
  if (value === '') return RUN_EVIDENCE_ACTION;
  if (!READ_AGENT_ACTIONS.includes(value)) {
    throw new Error(`Invalid read-agent-run action: ${value}; the admitted actions are `
      + `${READ_AGENT_ACTIONS.join(', ')}`);
  }
  return value;
}

/**
 * The optional opaque cursor one dispatch names, or a named refusal.
 *
 * `CHAT_RUN_CURSOR` reaches the task as the action's last command argument, never
 * as an environment value; the token is passed back unchanged.
 */
export function readAgentRunCursor(env = process.env) {
  const value = env.CHAT_RUN_CURSOR ?? '';
  if (value === '') return undefined;
  if (typeof value !== 'string' || !CHAT_RUN_CURSOR.test(value)) {
    throw new Error('read-agent-run requires CHAT_RUN_CURSOR as an opaque [A-Za-z0-9_-]{1,512} token');
  }
  return value;
}

/**
 * The complete action/payload/cursor triple `read-agent-run` was dispatched with.
 *
 * Both actions require exactly the dispatched run id; a cursor belongs only to
 * `run-children`, because `run-evidence` reads one whole journal page and has no
 * second page. Every combination outside those two vectors is a named refusal.
 */
export function readAgentRunRequest(env = process.env) {
  const action = readAgentRunAction(env);
  const runId = chatRunId(env);
  const cursor = readAgentRunCursor(env);
  if (cursor !== undefined && action !== RUN_CHILDREN_ACTION) {
    throw new Error('Only the run-children action takes a read-agent-run cursor');
  }
  return { action, runId, ...(cursor === undefined ? {} : { cursor }) };
}

/**
 * The exact container command the admitted operation may register.
 *
 * `deploy-agent` keeps its unchanged read-only `schema-journal` probe;
 * `read-agent-run` is the same entry point with the selected action and the
 * dispatched run id, plus the cursor for `run-children` only. There is no fourth
 * vector, and a vector for any other operation does not exist.
 */
export function agentVerifyCommand(env = process.env) {
  const operation = env.INFRA_OPERATION;
  if (operation === 'read-agent-run') {
    const request = readAgentRunRequest(env);
    return Object.freeze(['node', READ_AGENT_ENTRY_POINT, request.action, request.runId,
      ...(request.cursor === undefined ? [] : [request.cursor])]);
  }
  if (operation === 'deploy-agent') {
    return Object.freeze(['node', READ_AGENT_ENTRY_POINT, 'schema-journal']);
  }
  throw new Error(`Only deploy-agent and read-agent-run register an agent-verify command; ${operation} has none`);
}

// The `anywear_agent_run_evidence` member sets. Top level 9, `run` 9, `finish` 2,
// each event 5.
const RUN_EVIDENCE_FIELDS = Object.freeze(['event_counts', 'event_total', 'events', 'finish',
  'last_seq', 'record_type', 'run', 'run_id', 'schema_version']);
const RUN_EVIDENCE_RUN_FIELDS = Object.freeze(['attempt', 'error_code', 'execution_token',
  'lease_expires_at', 'lease_owner', 'status', 'stop_reason', 'terminal', 'updated_at']);
const RUN_EVIDENCE_FINISH_FIELDS = Object.freeze(['present', 'seqs']);
const RUN_EVIDENCE_EVENT_FIELDS = Object.freeze(['child_run_id', 'created_at', 'kind', 'payload', 'seq']);
// The `anywear_agent_child_evidence` member sets: top level 6, each child 11, with
// no `created_at` on a child and `tool_call_id` null on a pre-v3 row.
const CHILD_EVIDENCE_FIELDS = Object.freeze(['children', 'next_cursor', 'record_type', 'run_id',
  'schema_version', 'truncated']);
const CHILD_EVIDENCE_CHILD_FIELDS = Object.freeze(['adopted_at', 'checkpoint_ns', 'error_code', 'id',
  'parent_step_no', 'result', 'result_truncated', 'slot', 'specialist', 'status', 'tool_call_id']);
// `chat.child_runs.status` is the image's closed four; a fifth value would be a
// record-shape change and needs a reviewed diff here.
const CHILD_STATUSES = Object.freeze(['running', 'succeeded', 'failed', 'adopted']);
// Every record type this reader knows. A stream that carries the other one is a
// contradiction, not a record to skip.
const KNOWN_RECORD_TYPES = Object.freeze([RUN_EVIDENCE_RECORD_TYPE, CHILD_EVIDENCE_RECORD_TYPE]);
// Timestamps are millisecond ISO-8601, exactly as the API page emits them.
const ISO_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RUN_EVIDENCE_MAX_EVENTS = 1000;

/** The named, fail-closed refusal of the bounded log read. */
export class RunEvidenceUnavailableError extends Error {
  constructor(detail) {
    super(`reader-evidence-unavailable: ${detail}`);
    this.name = 'RunEvidenceUnavailableError';
    this.reason = 'reader-evidence-unavailable';
  }
}

const unavailable = (detail) => new RunEvidenceUnavailableError(detail);

/**
 * Validate one `anywear_agent_run_evidence` record against the dispatched run id.
 *
 * Strict: exact members, the pinned schema, the dispatched `run_id`, the four
 * internal equalities and `finish`'s own list of every `finish` `seq` in the page.
 */
export function validateRunEvidenceRecord(record, expectedRunId) {
  exact(record, RUN_EVIDENCE_FIELDS, 'run evidence record');
  if (record.schema_version !== RUN_EVIDENCE_RECORD_VERSION
    || record.record_type !== RUN_EVIDENCE_RECORD_TYPE) {
    throw new Error(`Unknown ${RUN_EVIDENCE_RECORD_TYPE} schema`);
  }
  matches(record.run_id, CHAT_RUN_ID, 'run evidence run id');
  if (record.run_id !== expectedRunId) {
    throw new Error(`Run evidence names run ${record.run_id}, not the dispatched ${expectedRunId}`);
  }
  const run = exact(record.run, RUN_EVIDENCE_RUN_FIELDS, 'run evidence run');
  integer(run.attempt, 'run evidence attempt', 0);
  integer(run.execution_token, 'run evidence execution token', 0);
  if (typeof run.status !== 'string' || run.status.length === 0) throw new Error('Invalid run evidence status');
  for (const key of ['stop_reason', 'error_code', 'lease_owner']) {
    if (run[key] !== null && typeof run[key] !== 'string') throw new Error(`Invalid run evidence ${key}`);
  }
  if (run.lease_expires_at !== null) matches(run.lease_expires_at, ISO_MILLISECONDS, 'run evidence lease expiry');
  if (typeof run.terminal !== 'boolean') throw new Error('Invalid run evidence terminal');
  matches(run.updated_at, ISO_MILLISECONDS, 'run evidence updated_at');
  if (!Array.isArray(record.events) || record.events.length > RUN_EVIDENCE_MAX_EVENTS) {
    throw new Error(`Invalid run evidence events; at most ${RUN_EVIDENCE_MAX_EVENTS} are read`);
  }
  const seqs = [];
  for (const [index, event] of record.events.entries()) {
    exact(event, RUN_EVIDENCE_EVENT_FIELDS, `run evidence event ${index}`);
    integer(event.seq, 'run evidence event seq');
    if (seqs.length && !(seqs[seqs.length - 1] < event.seq)) {
      throw new Error('Run evidence events are not in strictly increasing seq order');
    }
    seqs.push(event.seq);
    if (typeof event.kind !== 'string' || event.kind.length === 0) throw new Error('Invalid run evidence event kind');
    if (event.child_run_id !== null) matches(event.child_run_id, CHAT_RUN_ID, 'run evidence event child run id');
    matches(event.created_at, ISO_MILLISECONDS, 'run evidence event created_at');
  }
  integer(record.event_total, 'run evidence event total', 0);
  if (record.event_total !== record.events.length) {
    throw new Error('Run evidence event_total differs from events.length');
  }
  // `event_counts` is the page's kinds only, one count per present kind.
  if (!record.event_counts || typeof record.event_counts !== 'object' || Array.isArray(record.event_counts)) {
    throw new Error('Invalid run evidence event counts');
  }
  const observedCounts = {};
  for (const event of record.events) observedCounts[event.kind] = (observedCounts[event.kind] ?? 0) + 1;
  if (Object.keys(record.event_counts).sort().join(',') !== Object.keys(observedCounts).sort().join(',')) {
    throw new Error('Run evidence event_counts names kinds the page does not carry');
  }
  for (const [kind, count] of Object.entries(record.event_counts)) {
    integer(count, `run evidence ${kind} count`, 0);
    if (count !== observedCounts[kind]) throw new Error(`Run evidence event count for ${kind} differs from the page`);
  }
  integer(record.last_seq, 'run evidence last_seq', 0);
  const lastSeq = record.events.length ? record.events[record.events.length - 1].seq : 0;
  if (record.last_seq !== lastSeq) throw new Error('Run evidence last_seq is not the last event seq');
  const finish = exact(record.finish, RUN_EVIDENCE_FINISH_FIELDS, 'run evidence finish');
  if (typeof finish.present !== 'boolean' || !Array.isArray(finish.seqs)) {
    throw new Error('Invalid run evidence finish');
  }
  let priorFinishSeq;
  for (const seq of finish.seqs) {
    integer(seq, 'run evidence finish seq');
    if (priorFinishSeq !== undefined && !(priorFinishSeq < seq)) {
      throw new Error('Run evidence finish seqs are not in strictly increasing order');
    }
    priorFinishSeq = seq;
  }
  if (finish.present !== finish.seqs.length > 0) {
    throw new Error('Run evidence finish presence disagrees with its seq list');
  }
  const observedFinish = record.events.filter((event) => event.kind === 'finish').map((event) => event.seq);
  if (canonicalJson(finish.seqs) !== canonicalJson(observedFinish)) {
    throw new Error('Run evidence finish seqs differ from the page');
  }
  return record;
}

/**
 * Validate one `anywear_agent_child_evidence` record against the dispatched run id.
 *
 * Strict: exact members, the pinned schema, the dispatched `run_id`, at most the
 * page's 50 children, each child's exact eleven members and the two internal
 * rules the page must satisfy to be exact evidence — a page is `truncated` only
 * when it carries a cursor to the first omitted row, and a `result` whose
 * canonical form exceeds 4096 bytes is carried only when `result_truncated` is
 * true. The children are also required to be in the `(parent_step_no, slot, id)`
 * order the keyset page promises, and every row appears once.
 */
export function validateChildEvidenceRecord(record, expectedRunId) {
  exact(record, CHILD_EVIDENCE_FIELDS, 'child evidence record');
  if (record.schema_version !== CHILD_EVIDENCE_RECORD_VERSION
    || record.record_type !== CHILD_EVIDENCE_RECORD_TYPE) {
    throw new Error(`Unknown ${CHILD_EVIDENCE_RECORD_TYPE} schema`);
  }
  matches(record.run_id, CHAT_RUN_ID, 'child evidence run id');
  if (record.run_id !== expectedRunId) {
    throw new Error(`Child evidence names run ${record.run_id}, not the dispatched ${expectedRunId}`);
  }
  if (!Array.isArray(record.children) || record.children.length > CHILD_EVIDENCE_PAGE_LIMIT) {
    throw new Error(`Invalid child evidence children; at most ${CHILD_EVIDENCE_PAGE_LIMIT} are read`);
  }
  if (typeof record.truncated !== 'boolean') throw new Error('Invalid child evidence truncated');
  if (record.next_cursor !== null) {
    matches(record.next_cursor, CHAT_RUN_CURSOR, 'child evidence next cursor');
  }
  // A cut page always names the last returned row: `truncated` without a cursor
  // would leave the omitted rows unreachable, and an empty cut page would hand the
  // operator a cursor back to the page it just read.
  if (record.truncated && record.next_cursor === null) {
    throw new Error('Child evidence is truncated without a next cursor');
  }
  if (record.truncated && record.children.length === 0) {
    throw new Error('Child evidence truncated an empty page');
  }
  const ids = new Set();
  let prior;
  for (const [index, child] of record.children.entries()) {
    exact(child, CHILD_EVIDENCE_CHILD_FIELDS, `child evidence child ${index}`);
    matches(child.id, CHAT_RUN_ID, `child evidence child ${index} id`);
    if (ids.has(child.id)) throw new Error('Child evidence repeats one child row within a page');
    ids.add(child.id);
    integer(child.parent_step_no, 'child evidence parent_step_no', 0);
    integer(child.slot, 'child evidence slot', 0);
    if (prior !== undefined) {
      const [priorStep, priorSlot, priorId] = prior;
      const increasing = child.parent_step_no > priorStep
        || (child.parent_step_no === priorStep
          && (child.slot > priorSlot || (child.slot === priorSlot && child.id > priorId)));
      if (!increasing) throw new Error('Child evidence children are not in strictly increasing key order');
    }
    prior = [child.parent_step_no, child.slot, child.id];
    if (typeof child.specialist !== 'string' || child.specialist.length === 0) {
      throw new Error('Invalid child evidence specialist');
    }
    if (!CHILD_STATUSES.includes(child.status)) throw new Error(`Invalid child evidence status: ${child.status}`);
    if (child.error_code !== null && (typeof child.error_code !== 'string' || child.error_code.length === 0)) {
      throw new Error('Invalid child evidence error_code');
    }
    if (child.tool_call_id !== null
      && (typeof child.tool_call_id !== 'string' || child.tool_call_id.length === 0)) {
      throw new Error('Invalid child evidence tool_call_id');
    }
    if (typeof child.checkpoint_ns !== 'string' || child.checkpoint_ns.length === 0) {
      throw new Error('Invalid child evidence checkpoint_ns');
    }
    if (child.adopted_at !== null) {
      matches(child.adopted_at, ISO_MILLISECONDS, 'child evidence adopted_at');
    }
    if (typeof child.result_truncated !== 'boolean') throw new Error('Invalid child evidence result_truncated');
    let bytes;
    try { bytes = Buffer.byteLength(canonicalJson(child.result), 'utf8'); } catch {
      throw new Error('Invalid child evidence result');
    }
    if (bytes > CHILD_EVIDENCE_RESULT_LIMIT && !child.result_truncated) {
      throw new Error('Child evidence carries an over-bound result without result_truncated');
    }
    // The image's own truncation is a string of at most the result cap; a boolean
    // set on a whole JSON value would claim a cut that did not happen.
    if (child.result_truncated && (bytes > CHILD_EVIDENCE_RESULT_LIMIT || typeof child.result !== 'string')) {
      throw new Error('Child evidence marks an unbounded result as truncated');
    }
  }
  return record;
}

/** The one summary line the step log carries beside the run-evidence record. */
export function runEvidenceSummary(record) {
  const finish = record.finish.present ? `present@${record.finish.seqs.join(',')}` : 'absent';
  return `Run evidence ${record.run_id}: status=${record.run.status} attempt=${record.run.attempt} `
    + `event_total=${record.event_total} last_seq=${record.last_seq} finish=${finish}`;
}

/** The one summary line the step log carries beside the child-evidence record. */
export function childEvidenceSummary(record) {
  const statuses = CHILD_STATUSES
    .map((status) => [status, record.children.filter((child) => child.status === status).length])
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${status}=${count}`);
  return `Child evidence ${record.run_id}: children=${record.children.length} `
    + `statuses=${statuses.length ? statuses.join(',') : 'none'} truncated=${record.truncated} `
    + `next_page=${record.next_cursor === null ? 'no' : 'yes'}`;
}

/**
 * Read the one record of the selected action from the authenticated stopped
 * `beta-anywear-agent-verify` task's CloudWatch stream.
 *
 * Returns the record after two complete matching scans. Malformed, ambiguous,
 * changing, wrong-type or absent evidence throws `reader-evidence-unavailable`;
 * the caller never prints a partial record.
 */
export async function readAgentRunLog(io, task, definition, {
  action = RUN_EVIDENCE_ACTION, chatRunId: expectedRunId, cursor } = {}) {
  if (!READ_AGENT_ACTIONS.includes(action)) throw new Error(`No reader exists for the agent-verify action ${action}`);
  matches(expectedRunId ?? '', CHAT_RUN_ID, 'dispatched chat run id');
  if (cursor !== undefined) {
    if (action !== RUN_CHILDREN_ACTION || typeof cursor !== 'string' || !CHAT_RUN_CURSOR.test(cursor)) {
      throw new Error('Only run-children reads a log with one opaque cursor');
    }
  }
  const recordType = action === RUN_CHILDREN_ACTION ? CHILD_EVIDENCE_RECORD_TYPE : RUN_EVIDENCE_RECORD_TYPE;
  const validate = action === RUN_CHILDREN_ACTION ? validateChildEvidenceRecord : validateRunEvidenceRecord;
  // The refusal sentences keep the delivered run-evidence wording byte for byte;
  // the child action is the same read under its own label.
  const label = action === RUN_CHILDREN_ACTION ? 'Child-evidence' : 'Run-evidence';
  const taskId = task?.taskArn?.match(
    /^arn:aws:ecs:ap-east-1:650880818323:task\/beta-anywear\/([a-f0-9]{32})$/)?.[1];
  const container = definition?.containerDefinitions?.find((item) => item.name === 'OneShot');
  const options = container?.logConfiguration?.options;
  const command = ['node', READ_AGENT_ENTRY_POINT, action, expectedRunId,
    ...(cursor === undefined ? [] : [cursor])];
  if (!taskId
    || task.clusterArn !== `arn:aws:ecs:${ONE_SHOT_REGION}:${ONE_SHOT_ACCOUNT}:cluster/${ONE_SHOT_CLUSTER}`
    || task.lastStatus !== 'STOPPED' || task.taskDefinitionArn !== definition?.taskDefinitionArn
    || definition.family !== RUN_EVIDENCE_FAMILY
    || canonicalJson(container?.command) !== canonicalJson(command)
    || container.logConfiguration.logDriver !== 'awslogs'
    || options?.['awslogs-group'] !== ONE_SHOT_LOG_GROUP
    || options['awslogs-region'] !== ONE_SHOT_REGION
    || options['awslogs-stream-prefix'] !== definition.family) {
    throw unavailable(`Exact stopped ${action} task/log destination is unproven`);
  }
  const args = ['logs', 'get-log-events', '--log-group-name', ONE_SHOT_LOG_GROUP,
    '--log-stream-name', `${definition.family}/OneShot/${taskId}`, '--start-from-head',
    '--limit', String(RUN_EVIDENCE_PAGE_LIMIT)];
  let previous;
  for (let attempt = 0; attempt < RUN_EVIDENCE_MAX_ATTEMPTS; attempt++) {
    let token;
    const seen = new Set();
    const messages = [];
    let bytes = 0;
    for (let page = 0; page < RUN_EVIDENCE_MAX_PAGES; page++) {
      const response = await io.aws([...args, ...(token ? ['--next-token', token] : [])]);
      if (!Array.isArray(response.events) || response.events.length > RUN_EVIDENCE_PAGE_LIMIT
        || response.events.some((event) => typeof event?.message !== 'string')) {
        throw unavailable(`${label} log page is malformed`);
      }
      for (const event of response.events) {
        bytes += Buffer.byteLength(event.message, 'utf8');
        messages.push(event.message);
      }
      if (messages.length > RUN_EVIDENCE_MAX_MESSAGES) {
        throw unavailable(`${label} log inventory exceeds the message bound`);
      }
      if (bytes > RUN_EVIDENCE_MAX_MESSAGE_BYTES) {
        throw unavailable(`${label} log inventory exceeds the byte bound`);
      }
      const next = response.nextForwardToken;
      if (typeof next !== 'string' || !next || next.length > RUN_EVIDENCE_TOKEN_LIMIT) {
        throw unavailable(`${label} log pagination is unproven`);
      }
      if (next === token) break;
      if (seen.has(next) || page === RUN_EVIDENCE_MAX_PAGES - 1) {
        throw unavailable(`${label} log pagination did not complete`);
      }
      seen.add(next);
      token = next;
    }
    const records = [];
    for (const message of messages) {
      // Unrelated log messages are not evidence; a line that names a known record
      // type but cannot be parsed or validated fails closed rather than being
      // skipped, and the other record type in the same stream is a contradiction.
      if (!KNOWN_RECORD_TYPES.some((type) => message.includes(type))) continue;
      let value;
      try { value = parseJson(message); } catch { throw unavailable(`${label} log evidence is malformed`); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw unavailable(`${label} log evidence is malformed`);
      }
      if (!KNOWN_RECORD_TYPES.includes(value.record_type)) continue;
      if (value.record_type !== recordType) {
        throw unavailable(`${label} log evidence names ${value.record_type}, not ${recordType}`);
      }
      try { validate(value, expectedRunId); } catch (error) {
        throw unavailable(`${label} log evidence is malformed: ${error?.message ?? error}`);
      }
      records.push(value);
    }
    if (records.length > 1) throw unavailable(`${label} log evidence is ambiguous`);
    if (records.length === 1) {
      const current = canonicalJson(records[0]);
      // Two complete matching scans prove the stream settled after the task
      // stopped; a first partial view is not evidence.
      if (previous === current) return records[0];
      if (previous !== undefined) throw unavailable(`${label} log evidence changed during readback`);
      previous = current;
    } else previous = undefined;
    if (attempt < RUN_EVIDENCE_MAX_ATTEMPTS - 1) await io.sleep(RUN_EVIDENCE_RETRY_MS);
  }
  throw unavailable(`no complete ${action} record was observed in five complete scans`);
}

/** Read the one `anywear_agent_run_evidence` record (the delivered action). */
export async function readRunEvidenceLog(io, task, definition, { chatRunId: expectedRunId } = {}) {
  return readAgentRunLog(io, task, definition, { action: RUN_EVIDENCE_ACTION, chatRunId: expectedRunId });
}

/** Read the one `anywear_agent_child_evidence` page (issue #481). */
export async function readChildEvidenceLog(io, task, definition, { chatRunId: expectedRunId, cursor } = {}) {
  return readAgentRunLog(io, task, definition, { action: RUN_CHILDREN_ACTION,
    chatRunId: expectedRunId, cursor });
}
