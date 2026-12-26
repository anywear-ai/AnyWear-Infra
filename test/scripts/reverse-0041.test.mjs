import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REVERSE_0041_ACTION, REVERSE_0041_COMMAND, REVERSE_0041_JOURNAL_ROW_ID,
  REVERSE_0041_RETIRED_MIGRATION, REVERSE_0041_SNAPSHOT_ENV, REVERSE_0041_WINDOW_ENV,
  Reverse0041IndeterminateError,
  assertReverse0041BaselineRecord, assertReverse0041Quiescence, assertReverse0041RecoveredRecord,
  parseReverse0041Messages, readReverse0041FailureOutcome, readReverse0041ResultLog,
  reverse0041Inputs, runReverse0041, validateReverse0041Completed,
  verifyReverse0041Snapshot,
} from '../../scripts/lib/reverse-0041.mjs';
import { validateSchemaAsset, validateReverse0041CandidateSchemaAsset } from '../../scripts/lib/schema-asset.mjs';
import { validateOperationInputs } from '../../scripts/runtime-operation.mjs';
import { assertAwsAllowed, assertOneShotAllowed, sessionPolicy, operationFamilies,
  operationRoles, verifyActions, families, workflowOperations } from '../../scripts/lib/operation-boundaries.mjs';
import { changedStackNames } from '../../scripts/lib/operation-stacks.mjs';

const serviceCommit = 'b'.repeat(40);
const imageDigest = `sha256:${'9'.repeat(64)}`;
const snapshotIdentifier = 'anywear-beta-schema35-baseline-1';
const maintenanceWindowId = 'anywear-554-maintenance-1';
const retiredHash = REVERSE_0041_RETIRED_MIGRATION.hash;
const sha = value => createHash('sha256').update(value).digest('hex');

// The reviewed contract of the delivered schema-35 applied journal: 42 rows with
// ids 389..430; the final row is the exact 0041 row from the recovery plan.
function appliedRows() {
  const rows = [];
  for (let index = 0; index < 42; index++) {
    const last = index === 41;
    rows.push({
      id: 389 + index,
      hash: last ? retiredHash : sha(`baseline-migration-${index}`),
      created_at: last ? REVERSE_0041_RETIRED_MIGRATION.created_at : 1_700_000_000_000 + index * 1000,
      tag: last ? '0041_service_actions'
        : index === 40 ? '0040_weather_snapshot_cache_leases' : `0${String(index).padStart(3, '0')}_baseline_${index}`,
    });
  }
  return rows;
}

function baselineRecord(overrides = {}) {
  return {
    schema_version: 1,
    record_type: 'anywear_applied_schema',
    applied_schema_version: 35,
    journal_table_present: true,
    applied: appliedRows(),
    local_journal_length: 41,
    ...overrides,
  };
}

function recoveredRecord(before = baselineRecord(), overrides = {}) {
  return {
    ...before,
    applied_schema_version: 34,
    applied: before.applied.slice(0, 41),
    local_journal_length: 41,
    ...overrides,
  };
}

// A valid sealed no-DDL candidate `service-schema.json`: schema 34/34, the whole
// 41-entry journal, tail 0040_weather_snapshot_cache_leases.
function candidateAsset({
  currentVersion = 34, minimumVersion = 34, minimumMigrationCount = 41, count = 41,
  tail = '0040_weather_snapshot_cache_leases', extraMigration = undefined,
} = {}) {
  const entries = [];
  const migrations = [];
  for (let index = 0; index < count; index++) {
    const tag = index === count - 1 ? tail : `00${String(index).padStart(2, '0')}_candidate_${index}`;
    const when = 1_700_000_000_000 + index * 1000;
    entries.push({ idx: index, version: '7', when, tag, breakpoints: true });
    migrations.push({ id: tag, idx: index, created_at: when, sha256: sha(`candidate-migration-${index}`) });
  }
  if (extraMigration) {
    const index = migrations.length;
    const when = 1_700_000_000_000 + index * 1000;
    entries.push({ idx: index, version: '7', when, tag: extraMigration.id, breakpoints: true });
    migrations.push({ id: extraMigration.id, idx: index, created_at: when, sha256: extraMigration.sha256 });
  }
  return {
    schema_version: 1,
    record_type: 'anywear_service_schema',
    current_version: currentVersion,
    minimum_version: minimumVersion,
    minimum_migration_count: minimumMigrationCount,
    journal: { version: '7', dialect: 'postgresql', entries },
    migrations,
  };
}

function reverseEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main',
    AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1', ENABLE_BETA_MUTATION: 'true',
    INFRA_OPERATION: 'reverse-0041', INFRA_RETENTION_PROTECTION: 'true',
    SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit,
    [REVERSE_0041_SNAPSHOT_ENV]: snapshotIdentifier,
    [REVERSE_0041_WINDOW_ENV]: maintenanceWindowId,
    TESTER_EMAILS: '[]', DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: '',
    ...overrides,
  };
}

const release = { releaseTag: `service-artifacts-${serviceCommit}`, serviceCommit, imageDigest };

test('reverse-0041 is one manual mutate operation with its own two attestations', () => {
  assert.ok(workflowOperations['.github/workflows/mutate.yml'].includes('reverse-0041'));
  assert.equal(workflowOperations['.github/workflows/runtime.yml'].includes('reverse-0041'), false);
  assert.equal(operationFamilies['reverse-0041'], 'beta-schema');
  assert.deepEqual(changedStackNames('reverse-0041'), []);
  assert.deepEqual(operationRoles['reverse-0041'], ['verify', 'migrate']);
  assert.deepEqual(families(reverseEnv(), 'operation'), ['verify', 'migrate']);
  assert.deepEqual(verifyActions('reverse-0041'), ['schema-journal']);
  const parsed = validateOperationInputs(reverseEnv());
  assert.equal(parsed.operation, 'reverse-0041');
  assert.deepEqual(parsed.reverse_0041, {
    snapshot_identifier: snapshotIdentifier, maintenance_window_id: maintenanceWindowId });
  assert.deepEqual(reverse0041Inputs(reverseEnv()), {
    snapshot_identifier: snapshotIdentifier, maintenance_window_id: maintenanceWindowId });
});

test('reverse-0041 refuses missing, malformed and out-of-scope attestations before any credential', () => {
  for (const [label, override, pattern] of [
    ['missing snapshot', { [REVERSE_0041_SNAPSHOT_ENV]: '' }, /requires REVERSE_0041_SNAPSHOT_IDENTIFIER/],
    ['missing window', { [REVERSE_0041_WINDOW_ENV]: '' }, /requires REVERSE_0041_MAINTENANCE_WINDOW_ID/],
    ['snapshot starting with a digit', { [REVERSE_0041_SNAPSHOT_ENV]: '1bad' }, /Invalid reverse-0041 Aurora cluster snapshot identifier/],
    ['snapshot with a slash', { [REVERSE_0041_SNAPSHOT_ENV]: 'bad/snapshot' }, /Invalid reverse-0041 Aurora cluster snapshot identifier/],
    ['over-long snapshot', { [REVERSE_0041_SNAPSHOT_ENV]: `a${'b'.repeat(255)}` }, /Invalid reverse-0041 Aurora cluster snapshot identifier/],
    ['window with a space', { [REVERSE_0041_WINDOW_ENV]: 'window one' }, /Invalid reverse-0041 maintenance-window identifier/],
    ['empty window prefix', { [REVERSE_0041_WINDOW_ENV]: '-window' }, /Invalid reverse-0041 maintenance-window identifier/],
  ]) {
    assert.throws(() => validateOperationInputs(reverseEnv(override)), pattern, label);
  }
  // A delivery-chain trigger and a dispatching run are refused: the operation is
  // manual-only and cannot ride the Service deploy chain or a Client publication.
  assert.throws(() => validateOperationInputs(reverseEnv({ DELIVERY_TRIGGER: 'deploy',
    DISPATCHED_BY: 'https://github.com/anywear-ai/AnyWear-Service/actions/runs/1' })), /accepts no entry event/);
  assert.throws(() => validateOperationInputs(reverseEnv({ DELIVERY_TRIGGER: 'publish' })), /accepts no entry event/);
  assert.throws(() => validateOperationInputs(reverseEnv({ DISPATCHED_BY:
    'https://github.com/anywear-ai/AnyWear-Infra/actions/runs/7' })), /accepts no dispatched_by/);
  // Retention cannot be varied and neither the Client publication identity nor the
  // agent identity belongs to this operation.
  assert.throws(() => validateOperationInputs(reverseEnv({ INFRA_RETENTION_PROTECTION: 'false' })),
    /Only deployment and release recovery may vary retention protection/);
  assert.throws(() => validateOperationInputs(reverseEnv({ CLIENT_RUN_ID: '1' })),
    /accepts no client_run_id, client_run_attempt or client_bundle_digest/);
  assert.throws(() => validateOperationInputs(reverseEnv({ AGENT_ARTIFACT_TAG: `agent-artifacts-${'c'.repeat(40)}` })),
    /Only deploy-agent takes an agent artifact identity/);
  assert.throws(() => validateOperationInputs(reverseEnv({ TESTER_EMAILS: '["a@example.com"]' })),
    /Tester payload belongs only to the tester operations/);
  assert.throws(() => validateOperationInputs(reverseEnv({ SERVICE_ARTIFACT_TAG: '', SERVICE_COMMIT: '' })),
    /reverse-0041 requires the explicit Service release tag/);
  assert.throws(() => validateOperationInputs(reverseEnv({ SERVICE_COMMIT: 'not-a-commit' })),
    /Invalid Service release source commit/);
  // The attestations belong to reverse-0041 alone.
  const migrate = reverseEnv({ INFRA_OPERATION: 'migrate' });
  assert.throws(() => validateOperationInputs(migrate), /Only reverse-0041 takes the snapshot and maintenance-window attestations/);
  assert.throws(() => validateOperationInputs({ ...reverseEnv(), INFRA_OPERATION: 'migrate',
    [REVERSE_0041_SNAPSHOT_ENV]: '', [REVERSE_0041_WINDOW_ENV]: 'window-only' }),
  /Only reverse-0041 takes the snapshot and maintenance-window attestations/);
});

test('the schema candidate boundary is exactly 34/41 ending at 0040_weather_snapshot_cache_leases', () => {
  const valid = candidateAsset();
  assert.equal(validateReverse0041CandidateSchemaAsset(valid), valid);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(candidateAsset({ currentVersion: 35, minimumVersion: 35 })),
    /requires the sealed schema-34\/journal-41 no-DDL Service candidate/);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(candidateAsset({ minimumVersion: 33 })),
    /requires the sealed schema-34\/journal-41 no-DDL Service candidate/);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(candidateAsset({ currentVersion: 33, minimumVersion: 33,
    minimumMigrationCount: 41 })), /requires the sealed schema-34\/journal-41 no-DDL Service candidate/);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(candidateAsset({ minimumMigrationCount: 40 })),
    /Equal service schema versions must require the whole journal/);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(candidateAsset({ count: 40, minimumMigrationCount: 40 })),
    /requires the sealed schema-34\/journal-41 no-DDL Service candidate/);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(candidateAsset({ tail: '0040_something_else' })),
    /requires the sealed schema-34\/journal-41 no-DDL Service candidate/);
});

test('a schema asset carrying the retired 0041 migration is quarantined for every reader', () => {
  const delivered = candidateAsset({
    currentVersion: 35, minimumVersion: 35, minimumMigrationCount: 42, count: 41,
    tail: '0040_weather_snapshot_cache_leases',
    extraMigration: { id: '0041_service_actions', sha256: retiredHash },
  });
  assert.throws(() => validateSchemaAsset(delivered), /quarantined after reverse-0041/);
  assert.throws(() => validateReverse0041CandidateSchemaAsset(delivered), /quarantined after reverse-0041/);
  // The hash alone is sufficient to quarantine an asset renamed by a copy.
  const renamed = candidateAsset({
    currentVersion: 35, minimumVersion: 35, minimumMigrationCount: 42, count: 41,
    tail: '0040_weather_snapshot_cache_leases',
    extraMigration: { id: '0041_renamed_actions', sha256: retiredHash },
  });
  assert.throws(() => validateSchemaAsset(renamed), /quarantined after reverse-0041/);
  const renamedTag = candidateAsset({
    currentVersion: 35, minimumVersion: 35, minimumMigrationCount: 42, count: 41,
    tail: '0040_weather_snapshot_cache_leases',
    extraMigration: { id: '0041_service_actions', sha256: sha('different-sql') },
  });
  assert.throws(() => validateSchemaAsset(renamedTag), /quarantined after reverse-0041/);
  // The quarantine is a reader refusal only: the historical 26-migration fixture
  // (schema 22) still validates unchanged.
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/schema-boundary/schema-asset.json', import.meta.url), 'utf8'));
  assert.equal(validateSchemaAsset(fixture), fixture);
});

test('the baseline proof accepts only schema 35, 42 rows and the exact id 430 0041 row', () => {
  assert.equal(assertReverse0041BaselineRecord(baselineRecord()).applied_schema_version, 35);
  const mutate = (change) => {
    const record = baselineRecord();
    change(record);
    return record;
  };
  for (const [label, record, pattern] of [
    ['version 34', mutate(r => { r.applied_schema_version = 34; }), /requires application schema version 35/],
    ['version null', mutate(r => { r.applied_schema_version = null; }), /requires application schema version 35/],
    ['41 applied rows', mutate(r => { r.applied = r.applied.slice(0, 41); }), /requires exactly 42 applied journal rows/],
    ['43 applied rows', mutate(r => { r.applied.push({ ...r.applied[41], id: 431 }); }), /requires exactly 42 applied journal rows/],
    ['local journal 42', mutate(r => { r.local_journal_length = 42; }), /41-entry journal/],
    ['journal table absent', mutate(r => { r.journal_table_present = false; r.applied = []; }), /journal table to exist/],
    ['null tag', mutate(r => { r.applied[3].tag = null; }), /align with a local migration tag/],
    ['row id 431', mutate(r => { r.applied[41].id = 431; }), /final applied journal row to be id 430/],
    ['wrong tag', mutate(r => { r.applied[41].tag = '0041_other'; }), /final applied journal row to be id 430/],
    ['wrong hash', mutate(r => { r.applied[41].hash = sha('other'); }), /final applied journal row to be id 430/],
    ['wrong created_at', mutate(r => { r.applied[41].created_at = 1; }), /final applied journal row to be id 430/],
    ['duplicate 0041 tag earlier', mutate(r => { r.applied[5].tag = '0041_service_actions'; }), /exactly one applied row for 0041_service_actions/],
    ['duplicate id 430 earlier', mutate(r => { r.applied[5].id = 430; }), /strictly increasing id order/],
  ]) {
    assert.throws(() => assertReverse0041BaselineRecord(record), pattern, label);
  }
});

test('the postcondition requires schema 34, 41 identical preserved rows and no 0041 tail', () => {
  const before = baselineRecord();
  const after = recoveredRecord(before);
  assert.equal(assertReverse0041RecoveredRecord(before, after), after);
  for (const [label, record, pattern] of [
    ['still version 35', recoveredRecord(before, { applied_schema_version: 35 }), /postcondition requires application schema version 34/],
    ['42 rows', recoveredRecord(before, { applied: before.applied }), /postcondition requires exactly 41 applied journal rows/],
    ['41 rows with 0041 still present', recoveredRecord(before, { applied: [...before.applied.slice(0, 40), before.applied[41]] }),
      /found journal row 430 or the retired 0041 migration/],
    ['local journal 42', recoveredRecord(before, { local_journal_length: 42 }), /local journal length 41/],
    ['wrong tail', recoveredRecord(before, { applied: before.applied.slice(0, 41).map((row, index) => index === 40
      ? { ...row, tag: '0040_other' } : row) }), /journal tail 0040_weather_snapshot_cache_leases/],
    ['earlier row changed', recoveredRecord(before, { applied: before.applied.slice(0, 41).map((row, index) => index === 2
      ? { ...row, hash: sha('tampered') } : row) }), /first 41 journal rows are not identical/],
    ['journal table absent', recoveredRecord(before, { journal_table_present: false, applied: [] }), /journal table to exist/],
  ]) {
    assert.throws(() => assertReverse0041RecoveredRecord(before, record), pattern, label);
  }
});

const databaseHost = 'anywear-beta.cluster-abc.ap-east-1.rds.amazonaws.com';
const platformStack = {
  StackName: 'AnyWearPlatformStack-beta', StackStatus: 'UPDATE_COMPLETE',
  Outputs: [
    { OutputKey: 'EcsClusterName', OutputValue: 'beta-anywear' },
    { OutputKey: 'DatabaseHost', OutputValue: databaseHost },
  ],
};
const egressStack = { StackName: 'AnyWearEgressStack-beta', StackStatus: 'UPDATE_COMPLETE' };
const runtimeStackPresent = { StackName: 'AnyWearRuntimeStack-beta', StackStatus: 'UPDATE_COMPLETE' };
const agentStackPresent = { StackName: 'AnyWearAgentRuntimeStack-beta', StackStatus: 'UPDATE_COMPLETE' };
function stackAbsent(name) {
  const stderr = `aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${name} does not exist`;
  return Object.assign(new Error(stderr), { stderr });
}
function zeroServices(names) {
  return names.map(name => ({ serviceName: name, desiredCount: 0, runningCount: 0, pendingCount: 0 }));
}

function quiescenceIo({
  platform = platformStack, egress = egressStack, runtime = undefined, agent = undefined,
  runtimeServices = zeroServices(['beta-anywear-api', 'beta-anywear-worker']),
  agentServices = zeroServices(['beta-anywear-agent']), runningTasks = [],
  omitServices = {},
} = {}) {
  const calls = [];
  const aws = async (args) => {
    calls.push([...args]);
    if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
      const name = args[args.indexOf('--stack-name') + 1];
      const stack = { 'AnyWearPlatformStack-beta': platform, 'AnyWearEgressStack-beta': egress,
        'AnyWearRuntimeStack-beta': runtime, 'AnyWearAgentRuntimeStack-beta': agent }[name];
      if (stack === undefined || stack === null) throw stackAbsent(name);
      return { Stacks: [stack] };
    }
    if (args[0] === 'ecs' && args[1] === 'describe-services') {
      const requested = args.slice(args.indexOf('--services') + 1);
      const services = [...runtimeServices, ...agentServices]
        .filter(service => requested.includes(service.serviceName) && !omitServices[service.serviceName]);
      return { services };
    }
    if (args[0] === 'ecs' && args[1] === 'list-tasks') return { taskArns: runningTasks };
    if (args[0] === 'rds' && args[1] === 'describe-db-clusters') {
      return { DBClusters: [{ DBClusterIdentifier: 'anywear-beta', Endpoint: databaseHost, Engine: 'aurora-postgresql' }] };
    }
    if (args[0] === 'rds' && args[1] === 'describe-db-cluster-snapshots') {
      return { DBClusterSnapshots: [{ DBClusterSnapshotIdentifier: snapshotIdentifier, Status: 'available',
        DBClusterIdentifier: 'anywear-beta', SnapshotType: 'manual', Engine: 'aurora-postgresql',
        SnapshotCreateTime: '2026-12-26T00:00:00.000Z', DBClusterSnapshotArn: 'arn:aws:rds:ap-east-1:650880818323:cluster-snapshot:anywear-beta-schema35-baseline-1' }] };
    }
    throw new Error(`unexpected AWS call ${args.join(' ')}`);
  };
  return { calls, aws, now: () => Date.parse('2026-12-26T08:00:00.000Z') };
}

test('writer quiescence refuses a stopped-writer precondition that is not actually met', async () => {
  // A stopped environment has no Runtime or Agent stack but keeps Platform and
  // Egress (needed for the one-shot's image pull).
  const stopped = quiescenceIo();
  assert.deepEqual(await assertReverse0041Quiescence(stopped),
    { cluster: 'beta-anywear', runtime_present: false, agent_present: false });
  const scaled = quiescenceIo({ runtime: runtimeStackPresent, agent: agentStackPresent });
  assert.deepEqual(await assertReverse0041Quiescence(scaled),
    { cluster: 'beta-anywear', runtime_present: true, agent_present: true });

  const base = { runtime: runtimeStackPresent, agent: agentStackPresent };
  const cases = [
    ['Platform non-terminal', { platform: { ...platformStack, StackStatus: 'UPDATE_IN_PROGRESS' } }, /requires a terminal AnyWearPlatformStack-beta/],
    ['Platform absent', { platform: null }, /requires a terminal AnyWearPlatformStack-beta/],
    ['Egress absent', { egress: null }, /requires a terminal AnyWearEgressStack-beta/],
    ['Egress non-terminal', { egress: { ...egressStack, StackStatus: 'DELETE_IN_PROGRESS' } }, /requires a terminal AnyWearEgressStack-beta/],
    ['Runtime non-terminal', { ...base, runtime: { ...runtimeStackPresent, StackStatus: 'UPDATE_IN_PROGRESS' } }, /requires a terminal AnyWearRuntimeStack-beta/],
    ['API desired 1', { ...base, runtimeServices: [{ serviceName: 'beta-anywear-api', desiredCount: 1, runningCount: 0, pendingCount: 0 }, ...zeroServices(['beta-anywear-worker'])] },
      /requires beta-anywear-api scaled to zero.*1\/0\/0/],
    ['worker still running', { ...base, runtimeServices: [...zeroServices(['beta-anywear-api']), { serviceName: 'beta-anywear-worker', desiredCount: 0, runningCount: 1, pendingCount: 0 }] },
      /requires beta-anywear-worker scaled to zero.*0\/1\/0/],
    ['worker pending', { ...base, runtimeServices: [...zeroServices(['beta-anywear-api']), { serviceName: 'beta-anywear-worker', desiredCount: 0, runningCount: 0, pendingCount: 2 }] },
      /requires beta-anywear-worker scaled to zero.*0\/0\/2/],
    ['API service missing', { ...base, omitServices: { 'beta-anywear-api': true } }, /requires beta-anywear-api to exist and be scaled to zero/],
    ['Agent non-terminal', { ...base, agent: { ...agentStackPresent, StackStatus: 'UPDATE_IN_PROGRESS' } }, /requires a terminal AnyWearAgentRuntimeStack-beta/],
    ['Agent service still desired', { ...base, agentServices: [{ serviceName: 'beta-anywear-agent', desiredCount: 1, runningCount: 1, pendingCount: 0 }] },
      /requires beta-anywear-agent scaled to zero/],
    ['a one-shot task is RUNNING', { ...base, runningTasks: ['arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/abc'] },
      /requires no RUNNING task in beta-anywear/],
  ];
  for (const [label, options, pattern] of cases) {
    await assert.rejects(assertReverse0041Quiescence(quiescenceIo(options)), pattern, label);
  }
});

const inputs = { snapshot_identifier: snapshotIdentifier, maintenance_window_id: maintenanceWindowId };
const snapshotRecord = (patch = {}) => ({ DBClusterSnapshotIdentifier: snapshotIdentifier, Status: 'available',
  DBClusterIdentifier: 'anywear-beta', SnapshotType: 'manual', Engine: 'aurora-postgresql',
  SnapshotCreateTime: '2026-12-26T00:00:00.000Z', DBClusterSnapshotArn: 'arn:aws:rds:ap-east-1:650880818323:cluster-snapshot:x',
  ...patch });
function snapshotIo({ platform = platformStack, clusters, snapshots } = {}) {
  return {
    async aws(args) {
      if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') return { Stacks: [platform] };
      if (args[0] === 'rds' && args[1] === 'describe-db-clusters') {
        return { DBClusters: clusters ?? [{ DBClusterIdentifier: 'anywear-beta', Endpoint: databaseHost, Engine: 'aurora-postgresql' }] };
      }
      if (args[0] === 'rds' && args[1] === 'describe-db-cluster-snapshots') {
        return { DBClusterSnapshots: snapshots ?? [snapshotRecord()] };
      }
      throw new Error(`unexpected AWS call ${args.join(' ')}`);
    },
    now: () => Date.parse('2026-12-26T08:00:00.000Z'),
  };
}

test('the snapshot attestation must be one available cluster snapshot of the Beta Aurora cluster', async () => {
  const accepted = await verifyReverse0041Snapshot(snapshotIo(), inputs);
  assert.equal(accepted.snapshot_identifier, snapshotIdentifier);
  assert.equal(accepted.cluster_identifier, 'anywear-beta');

  for (const [label, patch, pattern] of [
    ['wrong identifier', { DBClusterSnapshotIdentifier: 'other' }, /names other, not anywear-beta-schema35-baseline-1/],
    ['not available', { Status: 'creating' }, /to be available; observed creating/],
    ['another cluster', { DBClusterIdentifier: 'other-cluster' }, /belongs to other-cluster, not anywear-beta/],
    ['shared snapshot type', { SnapshotType: 'shared' }, /manual or automated cluster snapshot/],
    ['wrong engine', { Engine: 'postgres' }, /snapshot engine is postgres/],
    ['created in the future', { SnapshotCreateTime: '2026-12-27T00:00:00.000Z' }, /created no later than this run/],
    ['malformed creation time', { SnapshotCreateTime: 'not-a-date' }, /created no later than this run/],
  ]) {
    await assert.rejects(verifyReverse0041Snapshot(snapshotIo({ snapshots: [snapshotRecord(patch)] }), inputs), pattern, label);
  }
  // A response with no single snapshot, and a host that no cluster names, refuse.
  await assert.rejects(verifyReverse0041Snapshot(snapshotIo({ snapshots: [] }), inputs),
    /resolve to exactly one Aurora cluster snapshot/);
  await assert.rejects(verifyReverse0041Snapshot(snapshotIo({ clusters: [{ DBClusterIdentifier: 'other',
    Endpoint: 'other-host', Engine: 'aurora-postgresql' }] }), inputs),
  /requires exactly one Aurora cluster with endpoint/);
  await assert.rejects(verifyReverse0041Snapshot(snapshotIo({ platform: { ...platformStack, Outputs: [] } }), inputs),
    /DatabaseHost output/);
});

const taskId = 'c'.repeat(32);
const taskArn = `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${taskId}`;
const definitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-migrate:4';
function reverseTask() {
  return { taskArn, clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear',
    lastStatus: 'STOPPED', taskDefinitionArn: definitionArn, containers: [{ name: 'OneShot', exitCode: 0, imageDigest }] };
}
function reverseDefinition(command = [...REVERSE_0041_COMMAND]) {
  return { taskDefinitionArn: definitionArn, family: 'beta-anywear-migrate',
    containerDefinitions: [{ name: 'OneShot', command, logConfiguration: { logDriver: 'awslogs',
      options: { 'awslogs-group': '/anywear/beta/one-shot', 'awslogs-region': 'ap-east-1',
        'awslogs-stream-prefix': 'beta-anywear-migrate' } } }] };
}
function completedRecord(overrides = {}) {
  return { event: 'reverse_0041_completed', code: 'REVERSE_0041_OK',
    maintenance_window_id: maintenanceWindowId, snapshot_identifier: snapshotIdentifier,
    from_schema_version: 35, to_schema_version: 34, journal_rows_before: 42, journal_rows_after: 41,
    deleted_journal_id: 430, service_commit: serviceCommit, image_digest: imageDigest, ...overrides };
}
const expectedOutcome = { maintenance_window_id: maintenanceWindowId,
  snapshot_identifier: snapshotIdentifier, service_commit: serviceCommit, image_digest: imageDigest };

function resultLogIo(messages) {
  const calls = [];
  return {
    calls,
    async aws(args) {
      calls.push([...args]);
      if (args.includes('--next-token')) return { events: [], nextForwardToken: 'forward-1' };
      return { events: messages.map(message => ({ message })), nextForwardToken: 'forward-1' };
    },
    async sleep() {},
  };
}

test('the Service success record must name this run and the exact 35→34 journal/version values', async () => {
  const valid = completedRecord();
  assert.equal(validateReverse0041Completed(valid, expectedOutcome), valid);
  for (const [label, patch, pattern] of [
    ['wrong event', { event: 'reverse_0041_refused' }, /unexpected identity/],
    ['wrong code', { code: 'REVERSE_0041_REFUSED' }, /unexpected identity/],
    ['other window', { maintenance_window_id: 'other-window' }, /different maintenance window/],
    ['other snapshot', { snapshot_identifier: 'other-snapshot' }, /different snapshot/],
    ['from 34', { from_schema_version: 34 }, /from_schema_version=34, not 35/],
    ['to 35', { to_schema_version: 35 }, /to_schema_version=35, not 34/],
    ['rows before 41', { journal_rows_before: 41 }, /journal_rows_before=41, not 42/],
    ['rows after 42', { journal_rows_after: 42 }, /journal_rows_after=42, not 41/],
    ['deleted id 431', { deleted_journal_id: 431 }, /deleted_journal_id=431, not 430/],
    ['other commit', { service_commit: 'd'.repeat(40) }, /different Service commit/],
    ['other image', { image_digest: `sha256:${'8'.repeat(64)}` }, /different image digest/],
  ]) {
    assert.throws(() => validateReverse0041Completed(completedRecord(patch), expectedOutcome), pattern, label);
  }
  // A success log with a refused record or no record is never a success.
  const completedMessage = JSON.stringify(completedRecord());
  const refusedMessage = JSON.stringify({ event: 'reverse_0041_refused', code: 'REVERSE_0041_REFUSED',
    gate: 'service_actions_rows', message: 'nonzero service_actions rows' });
  const ok = await readReverse0041ResultLog(resultLogIo([completedMessage]), reverseTask(), reverseDefinition(), expectedOutcome);
  assert.equal(ok.event, 'reverse_0041_completed');
  await assert.rejects(readReverse0041ResultLog(resultLogIo([refusedMessage]), reverseTask(), reverseDefinition(), expectedOutcome),
    /gate service_actions_rows/);
  await assert.rejects(readReverse0041ResultLog(resultLogIo([]), reverseTask(), reverseDefinition(), expectedOutcome),
    /completed result evidence is unavailable/);
  await assert.rejects(readReverse0041ResultLog(resultLogIo([completedMessage, completedMessage]), reverseTask(),
    reverseDefinition(), expectedOutcome), /exactly one completed result record/);
  await assert.rejects(readReverse0041ResultLog(resultLogIo([completedMessage]), reverseTask(),
    reverseDefinition(['node', 'dist/migrate.js']), expectedOutcome), /task\/log destination is unproven/);
  await assert.rejects(readReverse0041ResultLog(resultLogIo(['{"event":"reverse_0041_completed"']), reverseTask(),
    reverseDefinition(), expectedOutcome), /result log line is malformed/);
  // The post-commit read-back failure outcome is distinct and names committed:true.
  const indeterminateMessage = JSON.stringify({ event: 'reverse_0041_indeterminate', code: 'REVERSE_0041_INDETERMINATE',
    committed: true, gate: 'post_commit_read_back', message: 'post-commit read-back failed' });
  await assert.rejects(readReverse0041ResultLog(resultLogIo([indeterminateMessage]), reverseTask(),
    reverseDefinition(), expectedOutcome), (error) => {
    assert.ok(error instanceof Reverse0041IndeterminateError);
    assert.equal(error.committed, true);
    assert.match(error.message, /indeterminate post-commit outcome/);
    return true;
  });
  const parsed = parseReverse0041Messages([completedMessage, refusedMessage, indeterminateMessage, 'pino line']);
  assert.equal(parsed.completed.length, 1);
  assert.equal(parsed.refused.length, 1);
  assert.equal(parsed.indeterminate.length, 1);
});

function failureLogIo(messages) {
  const calls = [];
  const io = {
    async aws(args) {
      calls.push([...args]);
      if (args[0] === 'ecs' && args[1] === 'describe-tasks') return { tasks: [reverseTask()] };
      if (args[0] === 'ecs' && args[1] === 'describe-task-definition') return { taskDefinition: reverseDefinition() };
      if (args[0] === 'logs' && args[1] === 'get-log-events') {
        if (args.includes('--next-token')) return { events: [], nextForwardToken: 'forward-1' };
        return { events: messages.map(message => ({ message })), nextForwardToken: 'forward-1' };
      }
      throw new Error(`unexpected AWS call ${args.join(' ')}`);
    },
    async sleep() {},
  };
  return { io, calls };
}

test('a failed one-shot is classified from its own task log: indeterminate is not a refusal', async () => {
  const launchError = Object.assign(new Error('One-shot execution failed'), { taskArn, taskDefinitionArn: definitionArn });
  const indeterminate = JSON.stringify({ event: 'reverse_0041_indeterminate', committed: true,
    gate: 'post_commit_read_back', message: 'post-commit read-back failed' });
  const refused = JSON.stringify({ event: 'reverse_0041_refused', gate: 'service_actions_rows', message: 'nonzero service_actions rows' });
  const { io } = failureLogIo([indeterminate]);
  assert.deepEqual(await readReverse0041FailureOutcome(io, launchError),
    { kind: 'indeterminate', record: JSON.parse(indeterminate) });
  const refusedIo = failureLogIo([refused]).io;
  assert.deepEqual(await readReverse0041FailureOutcome(refusedIo, launchError),
    { kind: 'refused', record: JSON.parse(refused) });
  // No identity, no matching outcome or a non-matching task leaves the caller's
  // original launch failure alone.
  assert.equal(await readReverse0041FailureOutcome(failureLogIo([indeterminate]).io, new Error('no identity')), null);
  assert.equal(await readReverse0041FailureOutcome(failureLogIo(['unrelated line']).io, launchError), null);
  await assert.rejects(readReverse0041FailureOutcome(failureLogIo([JSON.stringify({
    event: 'reverse_0041_indeterminate', committed: false })]).io, launchError), /does not state committed:true/);
});

test('one-shot admission and session policy carry only the reverse and verify vectors', () => {
  assertOneShotAllowed(reverseEnv(), 'migrate', REVERSE_0041_ACTION);
  assertOneShotAllowed(reverseEnv(), 'verify', 'schema-journal');
  assert.throws(() => assertOneShotAllowed(reverseEnv(), 'migrate'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(reverseEnv(), 'migrate', 'reverse-0041', '{}'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(reverseEnv(), 'verify', 'status'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(reverseEnv(), 'lifecycle', 'status'), /forbidden/);
  const migrateEnv = { ...reverseEnv(), INFRA_OPERATION: 'migrate', TESTER_EMAILS: '[]' };
  assertOneShotAllowed(migrateEnv, 'migrate');
  assert.throws(() => assertOneShotAllowed(migrateEnv, 'migrate', REVERSE_0041_ACTION), /forbidden/);
  assert.throws(() => assertOneShotAllowed(reverseEnv({ INFRA_OPERATION: 'deploy-platform' }), 'migrate', REVERSE_0041_ACTION), /forbidden/);

  const registration = (command, operation = reverseEnv()) => assertAwsAllowed(operation,
    ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify({
      family: 'beta-anywear-migrate',
      taskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-migration-task',
      executionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
      containerDefinitions: [{ name: 'OneShot', command }],
    })]);
  assert.doesNotThrow(() => registration([...REVERSE_0041_COMMAND]));
  for (const command of [['node', 'dist/migrate.js'], [...REVERSE_0041_COMMAND, 'extra'],
    ['node', 'dist/reverse-0041.js', 'extra'], ['dist/reverse-0041.js', 'node']]) {
    assert.throws(() => registration(command), /forbidden/, command.join(' '));
  }
  assert.doesNotThrow(() => registration(['node', 'dist/migrate.js'], migrateEnv));
  assert.throws(() => registration([...REVERSE_0041_COMMAND], migrateEnv), /forbidden/);
  assert.throws(() => registration([...REVERSE_0041_COMMAND], reverseEnv({ INFRA_OPERATION: 'deploy-platform' })), /forbidden/);
  const policy = sessionPolicy('runtime', reverseEnv(), 'operation');
  assert.ok(policy.length < 2048, `reverse-0041 session policy is ${policy.length} bytes`);
  const actions = JSON.parse(policy).Statement.flatMap(statement => [statement.Action].flat());
  for (const action of ['rds:DescribeDBClusterSnapshots', 'rds:DescribeDBClusters', 'ecs:RegisterTaskDefinition',
    'ecs:RunTask', 'iam:PassRole', 'ecs:DescribeServices']) assert.ok(actions.includes(action), action);
  assert.equal(actions.some(action => /s3:|cloudfront:|cloudformation:UpdateStack|cloudformation:ExecuteChangeSet/.test(action)), false);
  assert.match(policy, /beta-anywear-migrate/);
  assert.match(policy, /beta-anywear-verify/);
  assert.match(policy, /beta-anywear-migration-task/);
  assert.match(policy, /beta-anywear-verification-task/);
});

function orchestrationIo({ runningTasks = [] } = {}) {
  const calls = [];
  const oneShots = [];
  const io = quiescenceIo({ runningTasks });
  const base = quiescenceIo({ runningTasks });
  io.aws = async (args) => { calls.push([...args]); return base.aws(args); };
  io.oneShot = async (role, revision, action) => {
    oneShots.push([role, revision, action]);
    return { task: reverseTask(), definition: reverseDefinition() };
  };
  io.sleep = async () => {};
  return { io, calls, oneShots };
}

test('reverse-0041 refuses before any one-shot when quiescence, snapshot, baseline or candidate is wrong', async () => {
  const asset = candidateAsset();
  const valid = orchestrationIo();
  let reads = 0;
  await runReverse0041({ io: valid.io, env: reverseEnv(), release, candidateAsset: asset,
    readSchema: async () => (reads++ === 0 ? baselineRecord() : recoveredRecord()),
    readResult: async () => completedRecord() });
  assert.deepEqual(valid.oneShots, [['migrate', { digest: imageDigest, commit: serviceCommit }, 'reverse-0041']]);
  assert.equal(reads, 2);

  const badCandidate = candidateAsset({ tail: '0040_something_else' });
  // Any pre-launch refusal happens before the migrate one-shot is registered.
  const oneShotCalls = [];
  const surface = orchestrationIo();
  surface.io.oneShot = async (...args) => { oneShotCalls.push(args); return { task: reverseTask(), definition: reverseDefinition() }; };
  await assert.rejects(runReverse0041({ io: surface.io, env: reverseEnv(), release,
    candidateAsset: badCandidate, readSchema: async () => baselineRecord(), readResult: async () => completedRecord() }),
  /sealed schema-34\/journal-41 no-DDL Service candidate/);
  assert.equal(oneShotCalls.length, 0);

  const baselineCases = [
    ['wrong applied version', baselineRecord({ applied_schema_version: 34 })],
    ['wrong journal row count', baselineRecord({ applied: appliedRows().slice(0, 41) })],
    ['wrong retired hash', baselineRecord({ applied: appliedRows().map((row, index) => index === 41 ? { ...row, hash: sha('other') } : row) })],
  ];
  for (const [label, record] of baselineCases) {
    const s = orchestrationIo();
    await assert.rejects(runReverse0041({ io: s.io, env: reverseEnv(), release, candidateAsset: asset,
      readSchema: async () => record, readResult: async () => completedRecord() }), /./, label);
    assert.equal(s.oneShots.length, 0, label);
  }
  // A snapshot verification refusal also precedes the one-shot.
  const snap = orchestrationIo();
  const originalAws = snap.io.aws;
  snap.io.aws = async (args) => args[0] === 'rds' && args[1] === 'describe-db-cluster-snapshots'
    ? { DBClusterSnapshots: [] } : originalAws(args);
  await assert.rejects(runReverse0041({ io: snap.io, env: reverseEnv(), release, candidateAsset: asset,
    readSchema: async () => baselineRecord(), readResult: async () => completedRecord() }),
  /resolve to exactly one Aurora cluster snapshot/);
  assert.equal(snap.oneShots.length, 0);
});

test('a committed reverse that fails post-commit verification is failed and named in the summary', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reverse-0041-summary-'));
  try {
    const summary = path.join(dir, 'summary.md');
    const io = orchestrationIo();
    await assert.rejects(runReverse0041({ io: io.io, env: reverseEnv({ GITHUB_STEP_SUMMARY: summary }), release,
      candidateAsset: candidateAsset(), readSchema: async () => baselineRecord(),
      readResult: async () => completedRecord({ journal_rows_after: 42 }) }),
    /journal_rows_after=42, not 41/);
    assert.equal(io.oneShots.length, 1, 'the one-shot ran once; the failed result is not retried');
    assert.match(await readFile(summary, 'utf8'), /database changed and this run is failed\/unqualified/);

    // A Service refusal outcome is also a failed run and changes no summary success line.
    const refused = orchestrationIo();
    await assert.rejects(runReverse0041({ io: refused.io, env: reverseEnv(), release,
      candidateAsset: candidateAsset(), readSchema: async () => baselineRecord(),
      readResult: async () => { throw new Error('reverse-0041 was refused by the Service command (gate service_actions_rows)'); } }),
    /gate service_actions_rows/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('a non-zero Service one-shot exit is a failed run and reads no postcondition as success', async () => {
  const io = orchestrationIo();
  let postReads = 0;
  io.io.oneShot = async () => {
    throw new Error('One-shot execution failed; preserve task resources and inspect redacted run evidence');
  };
  await assert.rejects(runReverse0041({ io: io.io, env: reverseEnv(), release, candidateAsset: candidateAsset(),
    readSchema: async () => { postReads++; return baselineRecord(); },
    readResult: async () => { throw new Error('the failed task must not be read as a success record'); } }),
  /One-shot execution failed/);
  assert.equal(postReads, 1, 'only the pre-launch baseline read ran; no postcondition read followed a failed one-shot');
});

test('an indeterminate committed outcome is distinct, never re-run and requires operator review', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reverse-0041-indeterminate-'));
  try {
    const summary = path.join(dir, 'summary.md');
    const io = orchestrationIo();
    let launches = 0;
    io.io.oneShot = async () => {
      launches += 1;
      throw Object.assign(new Error('One-shot execution failed; preserve task resources and inspect redacted run evidence'),
        { taskArn, taskDefinitionArn: definitionArn });
    };
    let postReads = 0;
    await assert.rejects(runReverse0041({
      io: io.io, env: reverseEnv({ GITHUB_STEP_SUMMARY: summary }), release, candidateAsset: candidateAsset(),
      readSchema: async () => { postReads++; return baselineRecord(); },
      readResult: async () => { throw new Error('no success record may be read after a non-zero exit'); },
      readFailure: async (receivedIo, error) => {
        assert.equal(receivedIo, io.io);
        assert.equal(error.taskArn, taskArn);
        return { kind: 'indeterminate', record: { event: 'reverse_0041_indeterminate', committed: true } };
      },
    }), (error) => {
      assert.ok(error instanceof Reverse0041IndeterminateError);
      assert.equal(error.committed, true);
      assert.match(error.message, /may now be schema 34/);
      assert.match(error.message, /do not automatically re-run/i);
      return true;
    });
    assert.equal(launches, 1, 'an indeterminate outcome is never automatically re-run');
    assert.equal(postReads, 1, 'no postcondition read is attempted for an indeterminate outcome');
    const text = await readFile(summary, 'utf8');
    assert.match(text, /reverse-0041 indeterminate/);
    assert.match(text, /may now be schema 34/);
    assert.match(text, /do not automatically re-run/i);

    // A pre-commit refusal classification names the Service gate and states the
    // rolled-back schema-35 state; it is not the indeterminate message.
    const refused = orchestrationIo();
    refused.io.oneShot = async () => {
      throw Object.assign(new Error('One-shot execution failed; preserve task resources and inspect redacted run evidence'),
        { taskArn, taskDefinitionArn: definitionArn });
    };
    await assert.rejects(runReverse0041({
      io: refused.io, env: reverseEnv(), release, candidateAsset: candidateAsset(),
      readSchema: async () => baselineRecord(),
      readResult: async () => { throw new Error('no success record'); },
      readFailure: async () => ({ kind: 'refused', record: { gate: 'service_actions_rows', message: 'nonzero rows' } }),
    }), /gate service_actions_rows.*database stayed schema 35/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
