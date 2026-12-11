import { canonicalJson, exact, integer, matches, parseJson } from './json-contract.mjs';

// The `read-agent-run` reader (Issue #463).
//
// The sealed AnyWear-Agent image prints exactly one canonical-JSON
// `anywear_agent_run_evidence` line for the run an operator names:
//
//   node dist/agent-verify.js run-evidence <chat run uuid>
//
// This module owns the two pieces Infra needs to launch and read that line back:
// the exact command vector per admitted operation and the bounded read of the
// authenticated stopped task's own CloudWatch stream. It is the same shape
// `lifecycle-status.mjs` and `schema-gate.mjs` already use for their two readers:
// one proven task identity, a bounded paged scan, and two complete matching scans
// before the record is trusted.
//
// The record's member sets are exact, the way `anywear_applied_schema`'s are: top
// level 9 members, `run` 9, `finish` 2, each event 5. The four internal equalities
// (`event_total`, `event_counts`, `last_seq`, `finish.present`) are checked here,
// so a record that parses but disagrees with itself is refused rather than
// printed as evidence.
export const CHAT_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const RUN_EVIDENCE_RECORD_TYPE = 'anywear_agent_run_evidence';
export const RUN_EVIDENCE_RECORD_VERSION = 1;

// The one family and command the new operation registers. The stopped task's
// identity, its log destination and its command are all proven before a log read.
export const RUN_EVIDENCE_FAMILY = 'beta-anywear-agent-verify';
const RUN_EVIDENCE_ENTRY_POINT = 'dist/agent-verify.js';
const RUN_EVIDENCE_ACTION = 'run-evidence';

// The bounded log read: 16 pages x 1000 events, 4096 messages, 512 KiB of message
// bytes, five complete scans two seconds apart, and a next-token no longer than
// 4096 characters.
export const RUN_EVIDENCE_PAGE_LIMIT = 1000;
export const RUN_EVIDENCE_MAX_PAGES = 16;
export const RUN_EVIDENCE_MAX_MESSAGES = 4096;
export const RUN_EVIDENCE_MAX_MESSAGE_BYTES = 512 * 1024;
export const RUN_EVIDENCE_MAX_ATTEMPTS = 5;
export const RUN_EVIDENCE_RETRY_MS = 2000;
export const RUN_EVIDENCE_TOKEN_LIMIT = 4096;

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

/** The Infra refusal one non-zero `agent-verify run-evidence` exit maps to. */
export function runEvidenceRefusal(exitCode) {
  return RUN_EVIDENCE_EXITS.find((row) => row.exit === exitCode)?.reason ?? 'reader-failed';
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
 * The exact container command the admitted operation may register.
 *
 * `deploy-agent` keeps its unchanged read-only `schema-journal` probe;
 * `read-agent-run` is the same entry point with the run id as its one argument.
 * There is no third vector, and a vector for any other operation does not exist.
 */
export function agentVerifyCommand(env = process.env) {
  const operation = env.INFRA_OPERATION;
  if (operation === 'read-agent-run') {
    return Object.freeze(['node', RUN_EVIDENCE_ENTRY_POINT, RUN_EVIDENCE_ACTION, chatRunId(env)]);
  }
  if (operation === 'deploy-agent') {
    return Object.freeze(['node', RUN_EVIDENCE_ENTRY_POINT, 'schema-journal']);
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

/** The one summary line the step log carries beside the record. */
export function runEvidenceSummary(record) {
  const finish = record.finish.present ? `present@${record.finish.seqs.join(',')}` : 'absent';
  return `Run evidence ${record.run_id}: status=${record.run.status} attempt=${record.run.attempt} `
    + `event_total=${record.event_total} last_seq=${record.last_seq} finish=${finish}`;
}

/**
 * Read the one `anywear_agent_run_evidence` record from the authenticated stopped
 * `beta-anywear-agent-verify` task's CloudWatch stream.
 *
 * Returns the record after two complete matching scans. Malformed, ambiguous,
 * changing or absent evidence throws `reader-evidence-unavailable`; the caller
 * never prints a partial record.
 */
export async function readRunEvidenceLog(io, task, definition, { chatRunId: expectedRunId } = {}) {
  matches(expectedRunId ?? '', CHAT_RUN_ID, 'dispatched chat run id');
  const taskId = task?.taskArn?.match(
    /^arn:aws:ecs:ap-east-1:650880818323:task\/beta-anywear\/([a-f0-9]{32})$/)?.[1];
  const container = definition?.containerDefinitions?.find((item) => item.name === 'OneShot');
  const options = container?.logConfiguration?.options;
  const command = ['node', RUN_EVIDENCE_ENTRY_POINT, RUN_EVIDENCE_ACTION, expectedRunId];
  if (!taskId
    || task.clusterArn !== `arn:aws:ecs:${ONE_SHOT_REGION}:${ONE_SHOT_ACCOUNT}:cluster/${ONE_SHOT_CLUSTER}`
    || task.lastStatus !== 'STOPPED' || task.taskDefinitionArn !== definition?.taskDefinitionArn
    || definition.family !== RUN_EVIDENCE_FAMILY
    || canonicalJson(container?.command) !== canonicalJson(command)
    || container.logConfiguration.logDriver !== 'awslogs'
    || options?.['awslogs-group'] !== ONE_SHOT_LOG_GROUP
    || options['awslogs-region'] !== ONE_SHOT_REGION
    || options['awslogs-stream-prefix'] !== definition.family) {
    throw unavailable('Exact stopped run-evidence task/log destination is unproven');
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
        throw unavailable('Run-evidence log page is malformed');
      }
      for (const event of response.events) {
        bytes += Buffer.byteLength(event.message, 'utf8');
        messages.push(event.message);
      }
      if (messages.length > RUN_EVIDENCE_MAX_MESSAGES) {
        throw unavailable('Run-evidence log inventory exceeds the message bound');
      }
      if (bytes > RUN_EVIDENCE_MAX_MESSAGE_BYTES) {
        throw unavailable('Run-evidence log inventory exceeds the byte bound');
      }
      const next = response.nextForwardToken;
      if (typeof next !== 'string' || !next || next.length > RUN_EVIDENCE_TOKEN_LIMIT) {
        throw unavailable('Run-evidence log pagination is unproven');
      }
      if (next === token) break;
      if (seen.has(next) || page === RUN_EVIDENCE_MAX_PAGES - 1) {
        throw unavailable('Run-evidence log pagination did not complete');
      }
      seen.add(next);
      token = next;
    }
    const records = [];
    for (const message of messages) {
      // Unrelated log messages are not evidence; a line that names the record type
      // but cannot be parsed or validated fails closed rather than being skipped.
      if (!message.includes(RUN_EVIDENCE_RECORD_TYPE)) continue;
      let value;
      try { value = parseJson(message); } catch { throw unavailable('Run-evidence log evidence is malformed'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw unavailable('Run-evidence log evidence is malformed');
      }
      if (value.record_type !== RUN_EVIDENCE_RECORD_TYPE) continue;
      try { validateRunEvidenceRecord(value, expectedRunId); } catch (error) {
        throw unavailable(`Run-evidence log evidence is malformed: ${error?.message ?? error}`);
      }
      records.push(value);
    }
    if (records.length > 1) throw unavailable('Run-evidence log evidence is ambiguous');
    if (records.length === 1) {
      const current = canonicalJson(records[0]);
      // Two complete matching scans prove the stream settled after the task
      // stopped; a first partial view is not evidence.
      if (previous === current) return records[0];
      if (previous !== undefined) throw unavailable('Run-evidence log evidence changed during readback');
      previous = current;
    } else previous = undefined;
    if (attempt < RUN_EVIDENCE_MAX_ATTEMPTS - 1) await io.sleep(RUN_EVIDENCE_RETRY_MS);
  }
  throw unavailable('no complete run-evidence record was observed in five complete scans');
}
