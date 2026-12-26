import { appendFile } from 'node:fs/promises';
import { canonicalJson, parseJson } from './json-contract.mjs';
import { describeStack, runtimeStack, terminalStackStatuses } from './one-writer.mjs';
import { loadSchemaAsset, validateReverse0041CandidateSchemaAsset } from './schema-asset.mjs';
import {
  probeAppliedSchema, readAppliedSchemaLog, validateAppliedSchemaRecord,
} from './schema-gate.mjs';
import { SELECTED_RELEASE_DIRECTORY } from './release-inputs.mjs';

// Issue #554: the one manual, one-shot reverse of the delivered Service schema 35
// change (0041_service_actions). Nothing here runs from a deploy or a normal
// migration: `reverse-0041` is a separate mutate.yml operation that takes only
// the sealed schema-34/journal-41 no-DDL Service candidate and two explicit
// operator attestations. This module is the Infra wrapper around the reviewed
// Service command; it never sends SQL. Everything the database-side command
// re-checks inside its single transaction under the existing migration lock
// (2031001) is listed in the issue-local recovery plan (comment 8088208369).
export const REVERSE_0041_OPERATION = 'reverse-0041';
export const REVERSE_0041_ACTION = 'reverse-0041';
export const REVERSE_0041_SNAPSHOT_ENV = 'REVERSE_0041_SNAPSHOT_IDENTIFIER';
export const REVERSE_0041_WINDOW_ENV = 'REVERSE_0041_MAINTENANCE_WINDOW_ID';
// The exact Service entry point and argv. The image is the candidate artifact;
// this wrapper registers that one vector and nothing else under the existing
// `beta-anywear-migrate` one-shot family and existing migration task role.
export const REVERSE_0041_COMMAND = Object.freeze(['node', 'dist/reverse-0041.js']);
// The Service command's own lock constant, documented here so the Infra wrapper
// and the runbook name the same reviewed lock. The command acquires it itself.
export const REVERSE_0041_MIGRATION_LOCK_KEY = 2031001;
export const REVERSE_0041_JOURNAL_ROW_ID = 430;
export const REVERSE_0041_RETIRED_MIGRATION = Object.freeze({
  id: '0041_service_actions',
  hash: 'bdc11b106d3bf3b09e0ecce32d4c4f3d984a30c7eadcc31a1789f8a75cb48765',
  created_at: 1798250761347,
});
export const REVERSE_0041_FROM_SCHEMA = 35;
export const REVERSE_0041_TO_SCHEMA = 34;
export const REVERSE_0041_JOURNAL_BEFORE = 42;
export const REVERSE_0041_JOURNAL_AFTER = 41;
export const REVERSE_0041_BASELINE_TAIL = '0040_weather_snapshot_cache_leases';

/**
 * The Service command's post-commit read-back failure outcome: the transaction
 * was committed (or may have been) and the database may now be schema 34 even
 * though the one-shot exited non-zero. This is never a pre-commit refusal and
 * must never be re-run automatically; only operator review decides the next step.
 */
export class Reverse0041IndeterminateError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'Reverse0041IndeterminateError';
    this.indeterminate = true;
    this.committed = true;
  }
}

// Stack names are module-local: the shared exported constants live with the
// other operation modules and `lib/contracts.mjs` (one definition per shared
// constant; the entry-manifest check enforces it).
const PLATFORM_STACK = 'AnyWearPlatformStack-beta';
const EGRESS_STACK = 'AnyWearEgressStack-beta';
const AGENT_STACK = 'AnyWearAgentRuntimeStack-beta';
const RUNTIME_SERVICES = Object.freeze(['beta-anywear-api', 'beta-anywear-worker']);
const AGENT_SERVICE = 'beta-anywear-agent';

// RDS cluster snapshot identifiers are 1-255 letters, digits or hyphens, starting
// with a letter. The maintenance-window id is the operator's recorded identifier
// of the single authorized window; it is an attestation, not a parsed date.
const SNAPSHOT_IDENTIFIER = /^[A-Za-z][A-Za-z0-9-]{0,254}$/;
const MAINTENANCE_WINDOW_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * Validate the two operator attestations `reverse-0041` requires.
 *
 * Both values belong to this operation alone: every other operation refuses a
 * supplied value, exactly like the re-arm pair and the Client publication
 * identity. Missing or malformed values refuse in the credential-free preflight
 * before any job holds a token, an environment or an OIDC identity.
 */
export function reverse0041Inputs(env = process.env, operation = env.INFRA_OPERATION) {
  const snapshot = env[REVERSE_0041_SNAPSHOT_ENV] ?? '';
  const window = env[REVERSE_0041_WINDOW_ENV] ?? '';
  if (operation !== REVERSE_0041_OPERATION) {
    if (snapshot || window) {
      throw new Error(`Only ${REVERSE_0041_OPERATION} takes the snapshot and maintenance-window attestations; ${operation} accepts neither`);
    }
    return null;
  }
  if (typeof snapshot !== 'string' || snapshot.length === 0) {
    throw new Error(`${REVERSE_0041_OPERATION} requires ${REVERSE_0041_SNAPSHOT_ENV}: the recorded Aurora cluster snapshot taken in the schema-35 state`);
  }
  if (!SNAPSHOT_IDENTIFIER.test(snapshot)) throw new Error(`Invalid ${REVERSE_0041_OPERATION} Aurora cluster snapshot identifier`);
  if (typeof window !== 'string' || window.length === 0) {
    throw new Error(`${REVERSE_0041_OPERATION} requires ${REVERSE_0041_WINDOW_ENV}: the recorded identifier of the single authorized maintenance window`);
  }
  if (!MAINTENANCE_WINDOW_ID.test(window)) throw new Error(`Invalid ${REVERSE_0041_OPERATION} maintenance-window identifier`);
  return { snapshot_identifier: snapshot, maintenance_window_id: window };
}

function outputValue(stack, key) {
  return (stack?.Outputs ?? []).find(output => output?.OutputKey === key)?.OutputValue;
}

async function assertServicesScaledToZero(io, cluster, names, owner) {
  const response = await io.aws(['ecs', 'describe-services', '--cluster', cluster, '--services', ...names]);
  if (!Array.isArray(response.services)) throw new Error(`reverse-0041 could not read the ${owner} ECS services`);
  for (const name of names) {
    const service = response.services.find(candidate => candidate?.serviceName === name);
    if (!service) {
      throw new Error(`reverse-0041 requires ${name} to exist and be scaled to zero; it is not listed`);
    }
    const counts = ['desiredCount', 'runningCount', 'pendingCount'].map(field => service[field]);
    if (counts.some(value => !Number.isSafeInteger(value) || value !== 0)) {
      throw new Error(`reverse-0041 requires ${name} scaled to zero (desired/running/pending = 0/0/0); `
        + `observed ${counts.join('/')}`);
    }
  }
}

/**
 * Prove no writer can run while the reverse transaction executes.
 *
 * The maintenance window must leave Beta's persistent Platform stack and its
 * Egress stack terminal (the one-shot needs the latter's network to pull the
 * candidate image). Service writers are gone either because the Runtime stack is
 * absent or because both of its services are scaled to exactly zero. The Agent
 * stack is the same: absent, or its single service scaled to zero. Finally no
 * task may be RUNNING in the cluster — that catches a migration, verification,
 * lifecycle or other one-shot still in flight that the service counts do not.
 */
export async function assertReverse0041Quiescence(io) {
  const platform = await describeStack(io, PLATFORM_STACK);
  if (platform?.StackName !== PLATFORM_STACK || !terminalStackStatuses.has(platform.StackStatus)) {
    throw new Error(`reverse-0041 requires a terminal ${PLATFORM_STACK}; observed ${platform?.StackStatus ?? 'unavailable'}`);
  }
  const egress = await describeStack(io, EGRESS_STACK);
  if (egress?.StackName !== EGRESS_STACK || !terminalStackStatuses.has(egress.StackStatus)) {
    throw new Error(`reverse-0041 requires a terminal ${EGRESS_STACK} (the one-shot's network); observed ${egress?.StackStatus ?? 'absent'}`);
  }
  const cluster = outputValue(platform, 'EcsClusterName');
  if (typeof cluster !== 'string' || cluster.length === 0) {
    throw new Error(`reverse-0041 requires the ${PLATFORM_STACK} EcsClusterName output`);
  }
  const runtime = await describeStack(io, runtimeStack);
  if (runtime !== undefined) {
    if (runtime.StackName !== runtimeStack || !terminalStackStatuses.has(runtime.StackStatus)) {
      throw new Error(`reverse-0041 requires a terminal ${runtimeStack}; observed ${runtime?.StackStatus ?? 'unavailable'}`);
    }
    await assertServicesScaledToZero(io, cluster, RUNTIME_SERVICES, 'Runtime');
  }
  const agent = await describeStack(io, AGENT_STACK);
  if (agent !== undefined) {
    if (agent.StackName !== AGENT_STACK || !terminalStackStatuses.has(agent.StackStatus)) {
      throw new Error(`reverse-0041 requires a terminal ${AGENT_STACK}; observed ${agent?.StackStatus ?? 'unavailable'}`);
    }
    await assertServicesScaledToZero(io, cluster, [AGENT_SERVICE], 'Agent');
  }
  const listed = await io.aws(['ecs', 'list-tasks', '--cluster', cluster, '--desired-status', 'RUNNING']);
  if (!Array.isArray(listed.taskArns)) throw new Error(`reverse-0041 could not list RUNNING tasks in ${cluster}`);
  if (listed.taskArns.length !== 0) {
    throw new Error(`reverse-0041 requires no RUNNING task in ${cluster} before the one-shot; observed ${listed.taskArns.length}`);
  }
  return { cluster, runtime_present: runtime !== undefined, agent_present: agent !== undefined };
}

/**
 * Verify the snapshot attestation against RDS before any DDL.
 *
 * The snapshot must be one available Aurora PostgreSQL cluster snapshot of the
 * Beta cluster the Platform stack's DatabaseHost names, created no later than this
 * run's clock. Its identifier and creation time are recorded in the run log; its
 * retention/ownership remains the operator's runbook obligation.
 */
export async function verifyReverse0041Snapshot(io, inputs, { nowMs } = {}) {
  const platform = await describeStack(io, PLATFORM_STACK);
  const host = outputValue(platform, 'DatabaseHost');
  if (typeof host !== 'string' || host.length === 0) {
    throw new Error(`reverse-0041 requires the ${PLATFORM_STACK} DatabaseHost output to identify the Aurora cluster`);
  }
  const clusterResponse = await io.aws(['rds', 'describe-db-clusters']);
  const clusters = clusterResponse?.DBClusters;
  if (!Array.isArray(clusters)) throw new Error('reverse-0041 could not read the Aurora clusters');
  const matching = clusters.filter(cluster => cluster?.Endpoint === host);
  if (matching.length !== 1) {
    throw new Error(`reverse-0041 requires exactly one Aurora cluster with endpoint ${host}; observed ${matching.length}`);
  }
  const cluster = matching[0];
  const clusterId = cluster.DBClusterIdentifier;
  if (typeof clusterId !== 'string' || clusterId.length === 0) {
    throw new Error('reverse-0041 could not identify the Beta Aurora cluster');
  }
  if (!String(cluster.Engine ?? '').startsWith('aurora-postgresql')) {
    throw new Error(`reverse-0041 requires an aurora-postgresql cluster; observed ${cluster.Engine ?? 'unstated'}`);
  }
  const snapshotResponse = await io.aws(['rds', 'describe-db-cluster-snapshots',
    '--db-cluster-snapshot-identifier', inputs.snapshot_identifier]);
  const snapshots = snapshotResponse?.DBClusterSnapshots;
  if (!Array.isArray(snapshots) || snapshots.length !== 1) {
    throw new Error(`reverse-0041 requires snapshot ${inputs.snapshot_identifier} to resolve to exactly one Aurora cluster snapshot; `
      + `observed ${Array.isArray(snapshots) ? snapshots.length : 'no list'}`);
  }
  const snapshot = snapshots[0];
  if (snapshot.DBClusterSnapshotIdentifier !== inputs.snapshot_identifier) {
    throw new Error(`reverse-0041 snapshot response names ${snapshot.DBClusterSnapshotIdentifier ?? 'nothing'}, not ${inputs.snapshot_identifier}`);
  }
  if (snapshot.Status !== 'available') {
    throw new Error(`reverse-0041 requires snapshot ${inputs.snapshot_identifier} to be available; observed ${snapshot.Status ?? 'unstated'}`);
  }
  if (snapshot.DBClusterIdentifier !== clusterId) {
    throw new Error(`reverse-0041 snapshot ${inputs.snapshot_identifier} belongs to ${snapshot.DBClusterIdentifier ?? 'no cluster'}, not ${clusterId}`);
  }
  if (!['manual', 'automated'].includes(snapshot.SnapshotType)) {
    throw new Error(`reverse-0041 requires a manual or automated cluster snapshot; observed ${snapshot.SnapshotType ?? 'unstated'}`);
  }
  if (!String(snapshot.Engine ?? '').startsWith('aurora-postgresql')) {
    throw new Error(`reverse-0041 snapshot engine is ${snapshot.Engine ?? 'unstated'}, not aurora-postgresql`);
  }
  const createdAt = Date.parse(snapshot.SnapshotCreateTime);
  const clock = nowMs ?? (typeof io.now === 'function' ? io.now() : Date.now());
  if (!Number.isFinite(createdAt) || createdAt > clock) {
    throw new Error(`reverse-0041 requires snapshot ${inputs.snapshot_identifier} to be created no later than this run; observed ${snapshot.SnapshotCreateTime ?? 'unstated'}`);
  }
  return {
    snapshot_identifier: inputs.snapshot_identifier,
    snapshot_arn: snapshot.DBClusterSnapshotArn ?? null,
    snapshot_created_at: snapshot.SnapshotCreateTime,
    cluster_identifier: clusterId,
  };
}

/**
 * Assert the one exact delivered schema-35 baseline observed through the
 * schema-journal reader: application schema 35, 42 applied rows, and only the
 * final row 430 carrying 0041's tag/hash/created_at. Rows 1-41 must be the
 * candidate image's 41-entry journal and no tag may be missing. The Service
 * command re-checks the full baseline hash/timestamp list inside its transaction;
 * this is the Infra pre-launch proof against the live read.
 */
export function assertReverse0041BaselineRecord(record) {
  validateAppliedSchemaRecord(record);
  if (record.journal_table_present !== true) {
    throw new Error('reverse-0041 requires the applied Drizzle journal table to exist');
  }
  if (record.applied_schema_version !== REVERSE_0041_FROM_SCHEMA) {
    throw new Error(`reverse-0041 requires application schema version ${REVERSE_0041_FROM_SCHEMA} for anywear-service; `
      + `observed ${record.applied_schema_version ?? 'unrecorded'}`);
  }
  if (record.applied.length !== REVERSE_0041_JOURNAL_BEFORE) {
    throw new Error(`reverse-0041 requires exactly ${REVERSE_0041_JOURNAL_BEFORE} applied journal rows; observed ${record.applied.length}`);
  }
  if (record.local_journal_length !== REVERSE_0041_JOURNAL_AFTER) {
    throw new Error(`reverse-0041 requires the sealed no-DDL candidate image's ${REVERSE_0041_JOURNAL_AFTER}-entry journal; `
      + `observed local journal length ${record.local_journal_length}`);
  }
  if (record.applied.some(row => row.tag === null)) {
    throw new Error('reverse-0041 requires every applied journal row to align with a local migration tag');
  }
  const last = record.applied[record.applied.length - 1];
  if (last.id !== REVERSE_0041_JOURNAL_ROW_ID || last.tag !== REVERSE_0041_RETIRED_MIGRATION.id
    || last.hash !== REVERSE_0041_RETIRED_MIGRATION.hash
    || last.created_at !== REVERSE_0041_RETIRED_MIGRATION.created_at) {
    throw new Error(`reverse-0041 requires the final applied journal row to be id 430 tag 0041_service_actions `
      + `hash ${REVERSE_0041_RETIRED_MIGRATION.hash} created_at ${REVERSE_0041_RETIRED_MIGRATION.created_at}; `
      + `observed id ${last.id} tag ${last.tag} hash ${last.hash} created_at ${last.created_at}`);
  }
  const retiredRows = record.applied.filter(row => row.id === REVERSE_0041_JOURNAL_ROW_ID
    || row.tag === REVERSE_0041_RETIRED_MIGRATION.id || row.hash === REVERSE_0041_RETIRED_MIGRATION.hash);
  if (retiredRows.length !== 1) {
    throw new Error(`reverse-0041 requires exactly one applied row for 0041_service_actions; observed ${retiredRows.length}`);
  }
  return record;
}

/**
 * Assert the committed postcondition against the verified pre-change baseline:
 * schema 34, 41 rows with the exact same first 41 rows, local journal 41, no row
 * 430 / 0041 tag / 0041 hash, and the 0040 baseline at the tail.
 */
export function assertReverse0041RecoveredRecord(before, after) {
  validateAppliedSchemaRecord(after);
  if (after.journal_table_present !== true) {
    throw new Error('reverse-0041 postcondition requires the applied Drizzle journal table to exist');
  }
  if (after.applied_schema_version !== REVERSE_0041_TO_SCHEMA) {
    throw new Error(`reverse-0041 postcondition requires application schema version ${REVERSE_0041_TO_SCHEMA}; `
      + `observed ${after.applied_schema_version ?? 'unrecorded'}`);
  }
  if (after.applied.length !== REVERSE_0041_JOURNAL_AFTER) {
    throw new Error(`reverse-0041 postcondition requires exactly ${REVERSE_0041_JOURNAL_AFTER} applied journal rows; observed ${after.applied.length}`);
  }
  if (after.local_journal_length !== REVERSE_0041_JOURNAL_AFTER) {
    throw new Error('reverse-0041 postcondition requires local journal length 41 from the candidate image; '
      + `observed ${after.local_journal_length}`);
  }
  if (after.applied.some(row => row.id === REVERSE_0041_JOURNAL_ROW_ID
    || row.tag === REVERSE_0041_RETIRED_MIGRATION.id || row.hash === REVERSE_0041_RETIRED_MIGRATION.hash)) {
    throw new Error('reverse-0041 postcondition found journal row 430 or the retired 0041 migration still applied');
  }
  if (after.applied[after.applied.length - 1]?.tag !== REVERSE_0041_BASELINE_TAIL) {
    throw new Error(`reverse-0041 postcondition requires the journal tail ${REVERSE_0041_BASELINE_TAIL}`);
  }
  if (canonicalJson(after.applied) !== canonicalJson(before.applied.slice(0, REVERSE_0041_JOURNAL_AFTER))) {
    throw new Error('reverse-0041 postcondition: the first 41 journal rows are not identical to the verified pre-change baseline');
  }
  return after;
}

/**
 * Read the live applied schema through the existing read-only `schema-journal`
 * verify one-shot from the selected candidate image (its `dist/verify.js`), then
 * the authenticated stopped task's own log stream.
 */
export async function readReverse0041AppliedSchema(io, revision) {
  const probe = await probeAppliedSchema(io, revision);
  if (probe?.exitCode !== 0) {
    throw new Error(`reverse-0041 requires the read-only schema-journal probe to exit 0; observed exit code ${probe?.exitCode ?? 'unavailable'}`);
  }
  return readAppliedSchemaLog(io, probe.task, probe.definition);
}

/**
 * Validate the Service command's success record and that it names this run's two
 * attestations and the selected artifact. The optional extra members the Service
 * adds are allowed; every member relied on here is checked exactly.
 */
export function validateReverse0041Completed(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('reverse-0041 success record is not an object');
  }
  if (value.event !== 'reverse_0041_completed' || value.code !== 'REVERSE_0041_OK') {
    throw new Error(`reverse-0041 success record has an unexpected identity (${value.event ?? 'no event'}/${value.code ?? 'no code'})`);
  }
  if (value.maintenance_window_id !== expected.maintenance_window_id) {
    throw new Error('reverse-0041 success record names a different maintenance window');
  }
  if (value.snapshot_identifier !== expected.snapshot_identifier) {
    throw new Error('reverse-0041 success record names a different snapshot');
  }
  const fixed = {
    from_schema_version: REVERSE_0041_FROM_SCHEMA,
    to_schema_version: REVERSE_0041_TO_SCHEMA,
    journal_rows_before: REVERSE_0041_JOURNAL_BEFORE,
    journal_rows_after: REVERSE_0041_JOURNAL_AFTER,
    deleted_journal_id: REVERSE_0041_JOURNAL_ROW_ID,
  };
  for (const [key, expectedValue] of Object.entries(fixed)) {
    if (value[key] !== expectedValue) {
      throw new Error(`reverse-0041 success record has ${key}=${String(value[key])}, not ${expectedValue}`);
    }
  }
  if (value.service_commit !== expected.service_commit) {
    throw new Error('reverse-0041 success record names a different Service commit');
  }
  if (value.image_digest !== expected.image_digest) {
    throw new Error('reverse-0041 success record names a different image digest');
  }
  return value;
}

function reverse0041LogMessages(events, label) {
  if (!Array.isArray(events) || events.length > 1000
    || events.some(event => typeof event?.message !== 'string')) {
    throw new Error(`${label} log page is malformed`);
  }
  return events.map(event => event.message);
}

/**
 * Parse the three Service result record classes out of one log scan. Unrelated
 * pino lines are ignored; a line that looks like a result record but is not valid
 * JSON fails closed rather than being skipped.
 */
export function parseReverse0041Messages(messages) {
  const completed = [];
  const refused = [];
  const indeterminate = [];
  for (const message of messages) {
    if (!/"event"\s*:\s*"reverse_0041_(?:completed|refused|indeterminate)"/.test(message)) continue;
    let value;
    try { value = parseJson(message); }
    catch { throw new Error('reverse-0041 result log line is malformed'); }
    if (value?.event === 'reverse_0041_completed') completed.push(value);
    else if (value?.event === 'reverse_0041_refused') refused.push(value);
    else if (value?.event === 'reverse_0041_indeterminate') indeterminate.push(value);
  }
  return { completed, refused, indeterminate };
}

/**
 * Read and validate the authenticated stopped task's own log stream and return
 * every parsed result record class. Two complete matching scans are required
 * after task cessation; an empty stream returns empty arrays only after the
 * bounded ingestion budget.
 */
export async function readReverse0041TerminalEvidence(io, task, definition) {
  const taskId = task?.taskArn?.match(/^arn:aws:ecs:ap-east-1:650880818323:task\/beta-anywear\/([a-f0-9]{32})$/)?.[1];
  const container = definition?.containerDefinitions?.find(item => item.name === 'OneShot');
  const options = container?.logConfiguration?.options;
  if (!taskId || task.clusterArn !== 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear'
    || task.lastStatus !== 'STOPPED' || task.taskDefinitionArn !== definition?.taskDefinitionArn
    || definition.family !== 'beta-anywear-migrate'
    || canonicalJson(container?.command) !== canonicalJson([...REVERSE_0041_COMMAND])
    || container.logConfiguration.logDriver !== 'awslogs'
    || options?.['awslogs-group'] !== '/anywear/beta/one-shot'
    || options['awslogs-region'] !== 'ap-east-1' || options['awslogs-stream-prefix'] !== definition.family) {
    throw new Error('Exact stopped reverse-0041 task/log destination is unproven');
  }
  const args = ['logs', 'get-log-events', '--log-group-name', options['awslogs-group'],
    '--log-stream-name', `${definition.family}/OneShot/${taskId}`, '--start-from-head', '--limit', '1000'];
  let previous;
  for (let attempt = 0; attempt < 5; attempt++) {
    let token; const seen = new Set(); const messages = [];
    for (let page = 0; page < 16; page++) {
      const response = await io.aws([...args, ...(token ? ['--next-token', token] : [])]);
      messages.push(...reverse0041LogMessages(response.events, 'reverse-0041 result'));
      if (messages.length > 4096) throw new Error('reverse-0041 result log inventory exceeds its bound');
      const next = response.nextForwardToken;
      if (typeof next !== 'string' || !next || next.length > 4096) {
        throw new Error('reverse-0041 result log pagination is unproven');
      }
      if (next === token) break;
      if (seen.has(next) || page === 15) throw new Error('reverse-0041 result log pagination did not complete');
      seen.add(next); token = next;
    }
    const evidence = parseReverse0041Messages(messages);
    const present = evidence.completed.length + evidence.refused.length + evidence.indeterminate.length > 0;
    if (present) {
      const current = canonicalJson(evidence);
      if (previous === current) return evidence;
      if (previous !== undefined) throw new Error('reverse-0041 result log evidence changed during readback');
      previous = current;
    } else {
      // CloudWatch ingestion can lag the stopped task; an absent record is not yet
      // a refusal, so keep polling within the bounded attempt budget.
      previous = undefined;
    }
    if (attempt < 4) await io.sleep(2000);
  }
  return { completed: [], refused: [], indeterminate: [] };
}

/**
 * Read the launched reverse one-shot's own CloudWatch stream and require exactly
 * one completed record. A refused record, an ambiguous count, a malformed line or
 * a record naming different attestations/artifact fails the run; a failure never
 * turns into a success merely because the process exit was zero.
 */
export async function readReverse0041ResultLog(io, task, definition, expected) {
  const evidence = await readReverse0041TerminalEvidence(io, task, definition);
  if (evidence.refused.length > 0) {
    const record = evidence.refused[0];
    throw new Error(`reverse-0041 was refused by the Service command (gate ${record?.gate ?? 'unstated'}): ${record?.message ?? 'no message'}`);
  }
  if (evidence.indeterminate.length > 0) {
    throw new Reverse0041IndeterminateError('reverse-0041 reported an indeterminate post-commit outcome (committed:true); the database may be schema 34 and operator review is required');
  }
  if (evidence.completed.length > 1) {
    throw new Error(`reverse-0041 requires exactly one completed result record; observed ${evidence.completed.length}`);
  }
  if (evidence.completed.length === 1) {
    validateReverse0041Completed(evidence.completed[0], expected);
    return evidence.completed[0];
  }
  throw new Error('reverse-0041 completed result evidence is unavailable');
}

/**
 * Classify a non-zero one-shot exit from the stopped task's own log stream.
 *
 * `reverse_0041_indeterminate` with `committed:true` means the Service failed its
 * post-commit read-back: the database may now be schema 34 and must not be called
 * unchanged. `reverse_0041_refused` is the pre-commit refusal (transaction rolled
 * back). Anything else (no identity, unreadable log, unrelated task) returns null
 * so the caller keeps the launch failure it already had.
 */
export async function readReverse0041FailureOutcome(io, error) {
  const taskArn = error?.taskArn;
  const definitionArn = error?.taskDefinitionArn;
  if (typeof taskArn !== 'string' || typeof definitionArn !== 'string') return null;
  const task = (await io.aws(['ecs', 'describe-tasks', '--cluster', 'beta-anywear',
    '--tasks', taskArn]))?.tasks?.[0];
  const definition = (await io.aws(['ecs', 'describe-task-definition',
    '--task-definition', definitionArn]))?.taskDefinition;
  if (!task || !definition || task.taskArn !== taskArn) return null;
  let evidence;
  try { evidence = await readReverse0041TerminalEvidence(io, task, definition); }
  catch { return null; }
  if (evidence.indeterminate.length > 0) {
    if (evidence.indeterminate.length !== 1) {
      throw new Error('reverse-0041 requires exactly one indeterminate result record');
    }
    const record = evidence.indeterminate[0];
    if (record?.committed !== true) {
      throw new Error('reverse-0041 indeterminate record does not state committed:true');
    }
    return { kind: 'indeterminate', record };
  }
  if (evidence.refused.length > 0) {
    if (evidence.refused.length !== 1) {
      throw new Error('reverse-0041 requires exactly one refused result record');
    }
    return { kind: 'refused', record: evidence.refused[0] };
  }
  return null;
}

/**
 * Run the manual reverse-0041 operation.
 *
 * Order: candidate schema boundary → writer quiescence → verified snapshot →
 * schema-35/42 baseline read → exactly one `migrate` one-shot launched with the
 * `reverse-0041` action (Service command `node dist/reverse-0041.js`) → its one
 * completed result record → read-only postcondition read (schema 34/41 and the
 * unchanged first 41 rows). Any refusal before the launch leaves the DB untouched;
 * the Service command rolls back its single transaction on every in-transaction
 * mismatch. After the one-shot exits 0 a failed postcondition still fails the run
 * and appends the "database changed" summary line: it never reports success.
 */
export async function runReverse0041({
  io, env, release, candidateAsset,
  readSchema = readReverse0041AppliedSchema,
  readResult = readReverse0041ResultLog,
  readFailure = readReverse0041FailureOutcome,
} = {}) {
  const inputs = reverse0041Inputs(env);
  if (!inputs) throw new Error('reverse-0041 requires its explicit operator attestations');
  if (!release || typeof release.serviceCommit !== 'string' || typeof release.imageDigest !== 'string') {
    throw new Error('reverse-0041 requires the resolved candidate Service artifact identity');
  }
  let asset = candidateAsset;
  if (!asset) asset = (await loadSchemaAsset(SELECTED_RELEASE_DIRECTORY)).asset;
  validateReverse0041CandidateSchemaAsset(asset);
  const revision = { digest: release.imageDigest, commit: release.serviceCommit };
  const expected = {
    maintenance_window_id: inputs.maintenance_window_id,
    snapshot_identifier: inputs.snapshot_identifier,
    service_commit: release.serviceCommit,
    image_digest: release.imageDigest,
  };
  const quiescence = await assertReverse0041Quiescence(io);
  const snapshot = await verifyReverse0041Snapshot(io, inputs);
  const before = await readSchema(io, revision);
  assertReverse0041BaselineRecord(before);
  process.stdout.write(`reverse-0041 preconditions verified: window ${inputs.maintenance_window_id}; snapshot `
    + `${snapshot.snapshot_identifier} (${snapshot.snapshot_created_at}) of cluster ${snapshot.cluster_identifier}; `
    + `candidate ${release.releaseTag}@${release.serviceCommit}; cluster/ECS quiescence ${JSON.stringify(quiescence)}. `
    + `Launching the single Service reverse one-shot under migration lock ${REVERSE_0041_MIGRATION_LOCK_KEY}.\n`);
  let landed = false;
  try {
    let launched;
    try {
      launched = await io.oneShot('migrate', revision, REVERSE_0041_ACTION);
    } catch (error) {
      // A non-zero exit is normally a pre-commit refusal (the Service transaction
      // rolled back and the database is unchanged), but the Service's post-commit
      // read-back failure is an indeterminate committed outcome. Classify it from
      // the stopped task's own log before deciding what this run may claim.
      let outcome = null;
      try { outcome = await readFailure(io, error); }
      catch { outcome = null; }
      if (outcome?.kind === 'indeterminate') {
        const line = 'reverse-0041 indeterminate: the Service command reported committed:true after the one-shot '
          + `exited non-zero, so the database may now be schema ${REVERSE_0041_TO_SCHEMA} even though this run failed; `
          + 'do not automatically re-run. Operator review is required before any further action. '
          + `maintenance window ${inputs.maintenance_window_id}; snapshot ${inputs.snapshot_identifier}; `
          + `candidate ${release.releaseTag}@${release.serviceCommit}.`;
        process.stderr.write(`${line}\n`);
        if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`);
        throw new Reverse0041IndeterminateError(line, { cause: error });
      }
      if (outcome?.kind === 'refused') {
        const record = outcome.record ?? {};
        throw new Error(`reverse-0041 was refused by the Service command before commit (gate ${record.gate ?? 'unstated'}): `
          + `${record.message ?? 'no message'}; the transaction rolled back and the database stayed schema ${REVERSE_0041_FROM_SCHEMA}`, { cause: error });
      }
      throw error;
    }
    landed = true;
    const completed = await readResult(io, launched?.task, launched?.definition, expected);
    validateReverse0041Completed(completed, expected);
    const after = await readSchema(io, revision);
    assertReverse0041RecoveredRecord(before, after);
    const line = `reverse-0041 completed: Service release ${release.releaseTag}@${release.serviceCommit} image `
      + `${release.imageDigest}; maintenance window ${inputs.maintenance_window_id}; snapshot ${snapshot.snapshot_identifier}; `
      + `schema ${REVERSE_0041_FROM_SCHEMA}→${REVERSE_0041_TO_SCHEMA}; journal ${REVERSE_0041_JOURNAL_BEFORE}→${REVERSE_0041_JOURNAL_AFTER}; `
      + 'deleted journal id 430; first 41 journal rows unchanged.';
    process.stdout.write(`${line}\n`);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`);
    return { ...completed, snapshot, quiescence };
  } catch (error) {
    if (landed) {
      const line = 'reverse-0041: the Service one-shot exited 0, so the schema-35→34 transaction was committed, '
        + 'but post-commit verification failed; the database changed and this run is failed/unqualified. '
        + 'Follow the recovery runbook; do not redeploy a schema-35 artifact.';
      process.stderr.write(`${line}\n`);
      if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`);
    }
    throw error;
  }
}
