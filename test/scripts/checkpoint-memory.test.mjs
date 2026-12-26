import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  AGENT_CHECKPOINTER_LOCK_KEY, AGENT_CHECKPOINTER_ROLES,
  validateAgentCheckpointerDeclaration,
} from '../../scripts/lib/agent-checkpointer-declaration.mjs';
import { validateAgentSchemaAsset } from '../../scripts/lib/schema-asset.mjs';
import {
  CHECKPOINT_MEMORY_TUPLE, CHECKPOINT_SETUP_CANDIDATE, RECOVERY_A_CANDIDATE,
  RECOVERY_A_RETIRED_MIGRATION, RecoveryAIndeterminateError,
  assertAgentChatFloor, assertAgentChatHealth, assertAgentSchemaVersion,
  assertCheckpointDatabaseRoleSeparation, assertCheckpointMemoryCapabilities,
  assertCheckpointMaintenanceQuiescence, assertClientCompiledVersion,
  assertRecoveryACandidateAsset, assertRecoveryAPostState, assertRecoveryAPreState,
  assertServiceGlobalFloor, assertServiceRecoveredSchema,
  checkpointMemoryTupleDeclaration, checkpointSetupAuthorization, recoveryAAuthorization,
  runCheckpointSetupCandidate, runRecoveryACandidate, validateRecoveryAEvidence,
  verifyRecoveryASnapshot,
} from '../../scripts/lib/checkpoint-memory.mjs';
import { workflowOperations, operationRoles } from '../../scripts/lib/operation-boundaries.mjs';
import { agentCheckpointer, distinctRoleCheckpointer } from '../support/agent-checkpointer.mjs';

// Issue #559 candidate contracts. These tests exercise the changed code with no
// AWS/GitHub call: every boundary (`io`, evidence reader, launch, probe) is a fake.

const setupEnv = (overrides = {}) => ({
  INFRA_OPERATION: 'setup-agent-checkpoints',
  CHECKPOINT_SETUP_AUTHORIZED: 'true',
  CHECKPOINT_SETUP_MAINTENANCE_WINDOW_ID: '559-window-1',
  ...overrides,
});
const recoveryEnv = (overrides = {}) => ({
  INFRA_OPERATION: 'recover-service-0041',
  RECOVERY_A_AUTHORIZED: 'true',
  RECOVERY_A_MAINTENANCE_WINDOW_ID: '559-window-1',
  RECOVERY_A_SNAPSHOT_IDENTIFIER: 'anywear-beta-559-pre-recovery',
  ...overrides,
});

// ---------------------------------------------------------------------------
// The Agent declaration is mandatory and exact.
// ---------------------------------------------------------------------------
test('the exact Agent checkpointer declaration is accepted and every field is required', () => {
  const accepted = agentCheckpointer();
  assert.deepEqual(validateAgentCheckpointerDeclaration(accepted), accepted);
  assert.equal(accepted.setup_lock.key, 559005590001);
  assert.equal(AGENT_CHECKPOINTER_LOCK_KEY, 559005590001);
  assert.equal(accepted.roles.runtime.login, 'anywear_agent');
  assert.equal(accepted.roles.runtime.ddl, false);
  assert.equal(accepted.roles.migrate.ddl, true);
  assert.equal(accepted.roles.migrate.calls_setup, true);
  assert.deepEqual(accepted.roles, AGENT_CHECKPOINTER_ROLES);

  const mutations = [
    ['protocol', (declaration) => { declaration.protocol = 'durable-messages-v1'; }],
    ['package', (declaration) => { declaration.package = '@langchain/langgraph-checkpoint-postgres'; declaration.version = '1.1.4'; }],
    ['version', (declaration) => { declaration.version = '1.1.4'; }],
    ['schema', (declaration) => { declaration.schema = 'chat'; }],
    ['extra table', (declaration) => { declaration.tables = [...declaration.tables, 'chat.messages']; }],
    ['missing table', (declaration) => { declaration.tables = declaration.tables.slice(0, 3); }],
    ['gapped rows', (declaration) => { declaration.migration_rows = [0, 1, 2, 3, 5]; }],
    ['extra row', (declaration) => { declaration.migration_rows = [0, 1, 2, 3, 4, 5, 6]; }],
    ['new setup command', (declaration) => { declaration.setup_entrypoint = ['node', 'dist/agent-checkpoint-setup.js']; }],
    ['lock kind', (declaration) => { declaration.setup_lock.kind = 'pg_advisory_xact_lock'; }],
    ['lock key', (declaration) => { declaration.setup_lock.key = 559001; }],
    ['missing role behavior', (declaration) => { delete declaration.roles.runtime.ddl; }],
    ['runtime ddl true', (declaration) => { declaration.roles.runtime.ddl = true; }],
    ['migrate calls_setup false', (declaration) => { declaration.roles.migrate.calls_setup = false; }],
    ['readiness fail_closed false', (declaration) => { declaration.readiness.fail_closed = false; }],
    ['missing readiness reason', (declaration) => { declaration.readiness.failure_reasons = ['checkpoint-schema-missing']; }],
  ];
  for (const [label, mutate] of mutations) {
    const declaration = agentCheckpointer();
    mutate(declaration);
    assert.throws(() => validateAgentCheckpointerDeclaration(declaration), label === 'protocol' || label === 'package' || label === 'version' || label === 'schema'
      ? /Unsupported agent|Invalid agent checkpointer/ : /Invalid agent checkpointer/, label);
  }
  const missing = agentCheckpointer();
  delete missing.roles.runtime;
  assert.throws(() => validateAgentCheckpointerDeclaration(missing), /Invalid agent checkpointer roles/);
  const extra = agentCheckpointer();
  extra.unknown = true;
  assert.throws(() => validateAgentCheckpointerDeclaration(extra), /Invalid agent checkpointer declaration fields/);
});

test('the sealed agent-schema.json must carry the checkpointer member; a v7/#554 asset without it refuses', () => {
  const asset = (withDeclaration) => ({
    schema_version: 1, record_type: 'anywear_agent_schema', current_version: 8, minimum_version: 8,
    minimum_migration_count: 1,
    journal: { version: '7', dialect: 'postgresql',
      entries: [{ idx: 0, version: '7', when: 1000, tag: '0000_agent_baseline', breakpoints: true }] },
    migrations: [{ id: '0000_agent_baseline', idx: 0, created_at: 1000, sha256: 'a'.repeat(64) }],
    ...(withDeclaration ? { checkpointer: agentCheckpointer() } : {}),
  });
  assert.deepEqual(validateAgentSchemaAsset(asset(true)), asset(true));
  assert.throws(() => validateAgentSchemaAsset(asset(false)), /Invalid agent schema asset fields/);
  const wrong = asset(true);
  wrong.checkpointer.version = '1.1.4';
  assert.throws(() => validateAgentSchemaAsset(wrong), /Unsupported agent saver/);
});

test('the role-separation gate fails closed on the shipped single-login declaration and names the deviation', () => {
  assert.throws(() => assertCheckpointDatabaseRoleSeparation(agentCheckpointer()),
    (error) => /role separation is NOT met/.test(error.message)
      && /both anywear_agent/.test(error.message)
      && /not PostgreSQL grants/.test(error.message)
      && /open premise\/deviation/.test(error.message));
  // Only a hypothetical distinct-login declaration (not shipped) would pass; this
  // does not claim the current Agent artifact satisfies the approved grant gate.
  assert.deepEqual(assertCheckpointDatabaseRoleSeparation(distinctRoleCheckpointer()),
    { runtime: 'anywear_agent_runtime', migrate: 'anywear_agent_migrate' });
  assert.equal(validateAgentCheckpointerDeclaration(distinctRoleCheckpointer()).roles.runtime.login,
    'anywear_agent_runtime');
});

// ---------------------------------------------------------------------------
// Tuple 28 / 28 / 27 and capability declarations.
// ---------------------------------------------------------------------------
test('the candidate tuple is 28/28/27 and old Client 26, Agent v7 and Service 35 are refused', () => {
  const tuple = checkpointMemoryTupleDeclaration();
  assert.equal(tuple.client.compiled_version, 28);
  assert.equal(tuple.agent.chat_floor, 28);
  assert.equal(tuple.service.global_compiled_floor, 27);
  assert.equal(tuple.agent.schema_version, 8);
  assert.equal(tuple.state, 'candidate-not-published-not-accepted');
  assert.ok(Object.isFrozen(CHECKPOINT_MEMORY_TUPLE));

  assert.equal(assertClientCompiledVersion(28), 28);
  assert.throws(() => assertClientCompiledVersion(26), /old v26 artifacts are quarantined/);
  assert.throws(() => assertClientCompiledVersion(27), /requires 28/);
  assert.equal(assertAgentChatFloor(28), 28);
  assert.throws(() => assertAgentChatFloor(27), /requires 28; old v7 callers are refused/);
  assert.equal(assertServiceGlobalFloor(27), 27);
  assert.throws(() => assertServiceGlobalFloor(26), /requires 27; old Client 26 \/ Agent v7/);
  assert.equal(assertAgentSchemaVersion(8), 8);
  assert.throws(() => assertAgentSchemaVersion(7), /requires schema 8 \(old v7 is quarantined\)/);
  assert.deepEqual(assertServiceRecoveredSchema(34, 41), { schema_version: 34, journal_length: 41 });
  assert.throws(() => assertServiceRecoveredSchema(35, 42), /NOT compliant; Recovery-A requires schema 34\/journal 41/);
  assert.throws(() => assertServiceRecoveredSchema(35, 41), /NOT compliant; Recovery-A requires schema 34\/journal 41/);
  assert.throws(() => assertServiceRecoveredSchema(34, 42), /NOT compliant; Recovery-A requires schema 34\/journal 41/);
});

test('capabilities require durable-checkpoint-v1, durable_checkpoint v1 and checkpoint_memory v1 at min 28', () => {
  const capabilities = {
    chat_protocol: 'durable-checkpoint-v1', min_client_version: 28,
    durable_checkpoint: { version: 1, min_client_version: 28 },
    checkpoint_memory: { version: 1, min_client_version: 28 },
    conversations: { version: 1, enabled: true },
  };
  assert.deepEqual(assertCheckpointMemoryCapabilities(capabilities), capabilities);
  for (const mutate of [
    (value) => { value.chat_protocol = 'durable-messages-v1'; },
    (value) => { delete value.checkpoint_memory; },
    (value) => { value.checkpoint_memory.version = 2; },
    (value) => { value.durable_checkpoint.min_client_version = 27; },
    (value) => { value.min_client_version = 26; },
    (value) => { value.durable_checkpoint.extra = true; },
  ]) {
    const altered = structuredClone(capabilities);
    mutate(altered);
    assert.throws(() => assertCheckpointMemoryCapabilities(altered), /capabilit|min_client_version|chat_protocol/);
  }
  assert.throws(() => assertCheckpointMemoryCapabilities(null), /Invalid checkpoint-memory capabilities/);
});

test('/chat/health must prove the Agent chat floor, chat protocol and schema 8', () => {
  const body = { status: 'ok', minimum_client_version: 28, chat_protocol: 'durable-checkpoint-v1', schema_version: 8 };
  assert.deepEqual(assertAgentChatHealth(body), body);
  assert.throws(() => assertAgentChatHealth({ ...body, minimum_client_version: 26 }),
    /requires 28; old v7 callers are refused/);
  assert.throws(() => assertAgentChatHealth({ ...body, chat_protocol: 'durable-messages-v1' }),
    /chat_protocol durable-messages-v1 is not durable-checkpoint-v1/);
  assert.throws(() => assertAgentChatHealth({ ...body, schema_version: 7 }), /requires schema 8/);
  assert.throws(() => assertAgentChatHealth({ ...body, status: 'unavailable' }), /agent chat health status/);
});

// ---------------------------------------------------------------------------
// Candidate operation definitions: no automatic path exists.
// ---------------------------------------------------------------------------
test('the candidate setups are definitions only: no workflow operation, role or dispatch reaches them', async () => {
  assert.equal(CHECKPOINT_SETUP_CANDIDATE.operation, 'setup-agent-checkpoints');
  assert.deepEqual([...CHECKPOINT_SETUP_CANDIDATE.entrypoint], ['node', 'dist/agent-migrate.js']);
  assert.equal(CHECKPOINT_SETUP_CANDIDATE.family, 'agent-migrate');
  assert.equal(RECOVERY_A_CANDIDATE.operation, 'recover-service-0041');
  assert.equal(RECOVERY_A_CANDIDATE.family, 'migrate');
  for (const definition of [CHECKPOINT_SETUP_CANDIDATE, RECOVERY_A_CANDIDATE]) {
    assert.equal(definition.automatic, false);
    assert.equal(definition.dispatch, null);
    assert.equal(Object.values(workflowOperations).flat().includes(definition.operation), false);
    assert.equal(Object.hasOwn(operationRoles, definition.operation), false);
  }
  const workflow = await readFile(new URL('../../.github/workflows/mutate.yml', import.meta.url), 'utf8');
  assert.equal(workflow.includes('setup-agent-checkpoints'), false);
  assert.equal(workflow.includes('recover-service-0041'), false);
  // The existing deploy-agent/migrate vectors were not widened to a parallel command.
  const boundary = await readFile(new URL('../../scripts/lib/operation-boundaries.mjs', import.meta.url), 'utf8');
  assert.equal(boundary.includes('setup-agent-checkpoints'), false);
  assert.equal(boundary.includes('recover-service-0041'), false);
  // The Service-owned Recovery-A entry point is not invented by Infra.
  assert.equal(RECOVERY_A_CANDIDATE.service_command, null);
});

// ---------------------------------------------------------------------------
// Setup candidate gates.
// ---------------------------------------------------------------------------
function quiescenceWorld(overrides = {}) {
  const world = {
    stacks: {
      'AnyWearPlatformStack-beta': { StackName: 'AnyWearPlatformStack-beta', StackStatus: 'UPDATE_COMPLETE',
        Outputs: [{ OutputKey: 'EcsClusterName', OutputValue: 'beta-anywear' }] },
      'AnyWearEgressStack-beta': { StackName: 'AnyWearEgressStack-beta', StackStatus: 'CREATE_COMPLETE' },
      'AnyWearRuntimeStack-beta': { StackName: 'AnyWearRuntimeStack-beta', StackStatus: 'UPDATE_COMPLETE' },
      'AnyWearAgentRuntimeStack-beta': { StackName: 'AnyWearAgentRuntimeStack-beta', StackStatus: 'UPDATE_COMPLETE' },
    },
    services: {
      'beta-anywear-api': { serviceName: 'beta-anywear-api', desiredCount: 0, runningCount: 0, pendingCount: 0 },
      'beta-anywear-worker': { serviceName: 'beta-anywear-worker', desiredCount: 0, runningCount: 0, pendingCount: 0 },
      'beta-anywear-agent': { serviceName: 'beta-anywear-agent', desiredCount: 0, runningCount: 0, pendingCount: 0 },
    },
    runningTasks: [],
    ...overrides,
  };
  const calls = [];
  const io = { async aws(args) {
    calls.push(args.slice(0, 2).join('/'));
    if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
      const name = args[args.indexOf('--stack-name') + 1];
      const stack = world.stacks[name];
      if (!stack) throw new Error(`Stack with id ${name} does not exist`);
      return { Stacks: [stack] };
    }
    if (args[0] === 'ecs' && args[1] === 'describe-services') {
      const names = args.slice(args.indexOf('--services') + 1).filter((value) => !value.startsWith('--'));
      return { services: names.map((name) => world.services[name]).filter(Boolean) };
    }
    if (args[0] === 'ecs' && args[1] === 'list-tasks') return { taskArns: world.runningTasks };
    throw new Error(`unexpected AWS call ${args.slice(0, 2).join(' ')}`);
  } };
  return { io, calls, world };
}

test('checkpoint maintenance quiescence requires terminal stacks, all services 0/0/0 and no RUNNING task', async () => {
  const healthy = quiescenceWorld();
  const result = await assertCheckpointMaintenanceQuiescence(healthy.io);
  assert.equal(result.running_tasks, 0);
  assert.equal(result.cluster, 'beta-anywear');

  const scaled = quiescenceWorld();
  scaled.world.services['beta-anywear-worker'].runningCount = 1;
  await assert.rejects(assertCheckpointMaintenanceQuiescence(scaled.io),
    /Requires?|Quiescence requires beta-anywear-worker scaled to zero \(desired\/running\/pending = 0\/0\/0\); observed 0\/1\/0/);

  const running = quiescenceWorld();
  running.world.runningTasks = ['arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/abc'];
  await assert.rejects(assertCheckpointMaintenanceQuiescence(running.io), /no RUNNING task.*observed 1/);

  const updating = quiescenceWorld();
  updating.world.stacks['AnyWearPlatformStack-beta'].StackStatus = 'UPDATE_IN_PROGRESS';
  await assert.rejects(assertCheckpointMaintenanceQuiescence(updating.io), /requires a terminal AnyWearPlatformStack-beta/);

  const stopped = quiescenceWorld();
  delete stopped.world.stacks['AnyWearRuntimeStack-beta'];
  delete stopped.world.stacks['AnyWearAgentRuntimeStack-beta'];
  const stoppedResult = await assertCheckpointMaintenanceQuiescence(stopped.io);
  assert.equal(stoppedResult.runtime_present, false);
  assert.equal(stoppedResult.agent_present, false);

  const absentEgress = quiescenceWorld();
  delete absentEgress.world.stacks['AnyWearEgressStack-beta'];
  await assert.rejects(assertCheckpointMaintenanceQuiescence(absentEgress.io), /terminal AnyWearEgressStack-beta/);
});

test('the setup candidate needs the separate operation, explicit authorization flag and maintenance window', () => {
  assert.equal(checkpointSetupAuthorization(setupEnv()).maintenance_window_id, '559-window-1');
  assert.throws(() => checkpointSetupAuthorization(setupEnv({ INFRA_OPERATION: 'deploy-agent' })),
    /separate setup-agent-checkpoints candidate operation, not deploy-agent/);
  assert.throws(() => checkpointSetupAuthorization(setupEnv({ INFRA_OPERATION: 'migrate' })),
    /separate setup-agent-checkpoints candidate operation/);
  assert.throws(() => checkpointSetupAuthorization(setupEnv({ CHECKPOINT_SETUP_AUTHORIZED: '' })),
    /requires CHECKPOINT_SETUP_AUTHORIZED=true/);
  assert.throws(() => checkpointSetupAuthorization(setupEnv({ CHECKPOINT_SETUP_AUTHORIZED: 'false' })),
    /requires CHECKPOINT_SETUP_AUTHORIZED=true/);
  assert.throws(() => checkpointSetupAuthorization(setupEnv({ CHECKPOINT_SETUP_MAINTENANCE_WINDOW_ID: '' })),
    /requires CHECKPOINT_SETUP_MAINTENANCE_WINDOW_ID/);
});

test('the setup candidate refuses without the explicit flag before any AWS call', async () => {
  const world = quiescenceWorld();
  let probeCalls = 0;
  let launches = 0;
  await assert.rejects(runCheckpointSetupCandidate({
    io: world.io, env: setupEnv({ CHECKPOINT_SETUP_AUTHORIZED: '' }),
    release: { releaseTag: `agent-artifacts-${'b'.repeat(40)}`, agentCommit: 'b'.repeat(40), imageDigest: `sha256:${'a'.repeat(64)}` },
    declaration: distinctRoleCheckpointer(),
    probeReadiness: async () => { probeCalls += 1; return { result: 'missing' }; },
    launch: async () => { launches += 1; },
  }), /requires CHECKPOINT_SETUP_AUTHORIZED=true/);
  assert.deepEqual(world.calls, []);
  assert.equal(probeCalls, 0);
  assert.equal(launches, 0);
});

test('the setup candidate refuses the shipped single-login declaration at the role gate, before any launch', async () => {
  const world = quiescenceWorld();
  let probeCalls = 0;
  let launches = 0;
  await assert.rejects(runCheckpointSetupCandidate({
    io: world.io, env: setupEnv(),
    release: { releaseTag: `agent-artifacts-${'b'.repeat(40)}`, agentCommit: 'b'.repeat(40), imageDigest: `sha256:${'a'.repeat(64)}` },
    declaration: agentCheckpointer(),
    probeReadiness: async () => { probeCalls += 1; return { result: 'missing' }; },
    launch: async () => { launches += 1; },
  }), /role separation is NOT met/);
  assert.deepEqual(world.calls, []);
  assert.equal(probeCalls, 0);
  assert.equal(launches, 0);
});

test('the setup candidate needs its read-only probe and quiescence before the single launch', async () => {
  const release = { releaseTag: `agent-artifacts-${'b'.repeat(40)}`, agentCommit: 'b'.repeat(40), imageDigest: `sha256:${'a'.repeat(64)}` };
  const world = quiescenceWorld();
  await assert.rejects(runCheckpointSetupCandidate({
    io: world.io, env: setupEnv(), release, declaration: distinctRoleCheckpointer(),
  }), /requires the Agent-declared read-only readiness probe/);
  assert.deepEqual(world.calls, [], 'no AWS read before the probe requirement is met');

  const scaled = quiescenceWorld();
  scaled.world.services['beta-anywear-agent'].desiredCount = 1;
  let probeCalls = 0;
  let launches = 0;
  await assert.rejects(runCheckpointSetupCandidate({
    io: scaled.io, env: setupEnv(), release, declaration: distinctRoleCheckpointer(),
    probeReadiness: async () => { probeCalls += 1; return { result: 'missing' }; },
    launch: async () => { launches += 1; },
  }), /Quiescence requires beta-anywear-agent scaled to zero/);
  assert.equal(probeCalls, 0, 'the probe runs only after quiescence is proven');
  assert.equal(launches, 0);
});

test('the authorized setup candidate launches agent-migrate exactly once and requires a ready post-probe', async () => {
  const world = quiescenceWorld();
  const release = { releaseTag: `agent-artifacts-${'b'.repeat(40)}`, agentCommit: 'b'.repeat(40), imageDigest: `sha256:${'a'.repeat(64)}` };
  const phases = [];
  const launches = [];
  const result = await runCheckpointSetupCandidate({
    io: world.io, env: setupEnv(), release, declaration: distinctRoleCheckpointer(),
    probeReadiness: async ({ phase }) => { phases.push(phase); return { result: phase === 'after' ? 'ready' : 'missing' }; },
    launch: async (io, revision) => { launches.push(revision); return { task: 'stopped' }; },
  });
  assert.deepEqual(phases, ['before', 'after']);
  assert.deepEqual(launches, [{ commit: release.agentCommit, digest: release.imageDigest }]);
  assert.equal(launches.length, 1);
  assert.equal(result.operation, 'setup-agent-checkpoints');
  assert.equal(result.after.result, 'ready');
  assert.equal(result.quiescence.running_tasks, 0);

  const notReady = quiescenceWorld();
  let launchCount = 0;
  await assert.rejects(runCheckpointSetupCandidate({
    io: notReady.io, env: setupEnv(), release, declaration: distinctRoleCheckpointer(),
    probeReadiness: async ({ phase }) => ({ result: phase === 'after' ? 'incomplete' : 'missing' }),
    launch: async () => { launchCount += 1; },
  }), /post-setup checkpoint readiness probe is not ready/);
  assert.equal(launchCount, 1);
});

// ---------------------------------------------------------------------------
// Recovery-A candidate gates and evidence.
// ---------------------------------------------------------------------------
const SERVICE_COMMIT = 'c'.repeat(40);
const SERVICE_DIGEST = `sha256:${'d'.repeat(64)}`;
const SERVICE_RELEASE = { releaseTag: 'service-artifacts-0041', serviceCommit: SERVICE_COMMIT, imageDigest: SERVICE_DIGEST };
const hex = (index) => (index + 1).toString(16).padStart(64, '0');
const serviceAsset = (rows = 41) => {
  const base = rows === 42 ? 41 : rows;
  const migrations = Array.from({ length: base }, (_, index) => ({
    id: index === 40 ? '0040_weather_snapshot_cache_leases'
      : `00${String(index).padStart(2, '0')}_service_migration_${index}`,
    idx: index, created_at: 1000 + index * 10, sha256: hex(index),
  }));
  if (rows === 42) {
    migrations.push({ id: RECOVERY_A_RETIRED_MIGRATION.tag, idx: 41,
      created_at: RECOVERY_A_RETIRED_MIGRATION.created_at, sha256: RECOVERY_A_RETIRED_MIGRATION.hash });
  }
  const version = rows === 42 ? 35 : 34;
  return {
    schema_version: 1, record_type: 'anywear_service_schema', current_version: version, minimum_version: version,
    minimum_migration_count: rows,
    journal: { version: '7', dialect: 'postgresql',
      entries: migrations.map((migration) => ({ idx: migration.idx, version: '7', when: migration.created_at,
        tag: migration.id, breakpoints: true })) },
    migrations,
  };
};
const candidateAsset = serviceAsset(41);
const appliedRows = (asset, count) => asset.migrations.slice(0, count).map((migration) => ({
  id: migration.idx + 1, hash: migration.sha256, created_at: migration.created_at, tag: migration.id,
}));
const recoveryEvidence = (phase) => {
  const before = phase === 'before';
  const journal = before
    ? { schema_version: 1, record_type: 'anywear_applied_schema', applied_schema_version: 35,
        journal_table_present: true, local_journal_length: 41,
        applied: [...appliedRows(candidateAsset, 41), { id: 42, hash: RECOVERY_A_RETIRED_MIGRATION.hash,
          created_at: RECOVERY_A_RETIRED_MIGRATION.created_at, tag: null }] }
    : { schema_version: 1, record_type: 'anywear_applied_schema', applied_schema_version: 34,
        journal_table_present: true, local_journal_length: 41, applied: appliedRows(candidateAsset, 41) };
  return {
    schema_version: 1, record_type: 'anywear_recovery_a_evidence',
    service_commit: SERVICE_COMMIT, image_digest: SERVICE_DIGEST, journal,
    catalog: { service_actions_table: before, async_tasks_service_action_id: before,
      outfit_generations_service_action_id: before },
    counts: { service_actions_rows: 0, async_tasks_service_action_id_non_null: 0,
      outfit_generations_service_action_id_non_null: 0 },
  };
};

test('Recovery-A requires the sealed schema-34/journal-41 candidate; a schema-35 artifact refuses', () => {
  assert.deepEqual(assertRecoveryACandidateAsset(serviceAsset(41)), serviceAsset(41));
  assert.throws(() => assertRecoveryACandidateAsset(serviceAsset(42)),
    /requires the sealed schema-34\/journal-41 Service candidate.*schema-35\/journal-42 artifact is refused/);
  const carrying = structuredClone(candidateAsset);
  carrying.current_version = 35;
  assert.throws(() => assertRecoveryACandidateAsset(carrying), /requires the sealed schema-34\/journal-41/);
});

test('Recovery-A pre-state accepts only schema 35/journal 42 with zero rows/links and the exact 0041 tail', () => {
  const before = recoveryEvidence('before');
  assert.deepEqual(validateRecoveryAEvidence(before), before);
  assert.deepEqual(assertRecoveryAPreState(before, { asset: candidateAsset, release: SERVICE_RELEASE }), before);

  const cases = [
    ['any action row', (value) => { value.counts.service_actions_rows = 1; },
      /exactly zero service_actions rows in ANY status/],
    ['any async_tasks link', (value) => { value.counts.async_tasks_service_action_id_non_null = 1; },
      /zero non-null service_action_id links/],
    ['any outfit_generations link', (value) => { value.counts.outfit_generations_service_action_id_non_null = 1; },
      /zero non-null service_action_id links/],
    ['schema 34 pre-state', (value) => { value.journal.applied_schema_version = 34; },
      /pre-state must be schema 35\/journal 42/],
    ['41-row pre-state', (value) => { value.journal.applied = value.journal.applied.slice(0, 41); },
      /pre-state must be schema 35\/journal 42/],
    ['41-entry local journal mismatch', (value) => { value.journal.local_journal_length = 42; },
      /pre-state must be schema 35\/journal 42/],
    ['wrong 0041 hash', (value) => { value.journal.applied[41].hash = 'e'.repeat(64); },
      /42nd applied row to be the exact 0041_service_actions row/],
    ['wrong 0041 created_at', (value) => { value.journal.applied[41].created_at += 1; },
      /42nd applied row to be the exact 0041_service_actions row/],
    ['earlier row changed', (value) => { value.journal.applied[0].hash = 'e'.repeat(64); },
      /row 0 does not match the sealed candidate migration/],
    ['catalog missing a link column', (value) => { value.catalog.outfit_generations_service_action_id = false; },
      /requires the complete 0041 catalog/],
    ['different artifact', (value) => { value.service_commit = 'f'.repeat(40); },
      /different Service artifact/],
  ];
  for (const [label, mutate, pattern] of cases) {
    const value = structuredClone(before);
    mutate(value);
    assert.throws(() => assertRecoveryAPreState(value, { asset: candidateAsset, release: SERVICE_RELEASE }), pattern, label);
  }
});

test('Recovery-A post-state requires exact 34/41 preservation and no 0041 object; schema 35 is not compliant', () => {
  const before = recoveryEvidence('before');
  const after = recoveryEvidence('after');
  assert.deepEqual(assertRecoveryAPostState(after, { asset: candidateAsset, release: SERVICE_RELEASE, before }), after);
  assert.throws(() => assertRecoveryAPostState(before, { asset: candidateAsset, release: SERVICE_RELEASE, before }),
    /post-state must be schema 34\/journal 41/);
  const changed = structuredClone(after);
  changed.journal.applied[0].hash = 'e'.repeat(64);
  assert.throws(() => assertRecoveryAPostState(changed, { asset: candidateAsset, release: SERVICE_RELEASE, before }),
    /row 0 does not match the sealed candidate migration/);
  const wrongPreservation = structuredClone(before);
  wrongPreservation.journal.applied_schema_version = 34;
  wrongPreservation.journal.applied.pop();
  wrongPreservation.catalog = { service_actions_table: false, async_tasks_service_action_id: false,
    outfit_generations_service_action_id: false };
  wrongPreservation.journal.applied[0].hash = 'e'.repeat(64);
  assert.throws(() => assertRecoveryAPostState(wrongPreservation,
    { asset: candidateAsset, release: SERVICE_RELEASE, before }), /row 0 does not match the sealed candidate migration/);
  const leftover = structuredClone(after);
  leftover.catalog.service_actions_table = true;
  assert.throws(() => assertRecoveryAPostState(leftover, { asset: candidateAsset, release: SERVICE_RELEASE, before }),
    /still reports a 0041 object/);
  const nonzero = structuredClone(after);
  nonzero.counts.async_tasks_service_action_id_non_null = 1;
  assert.throws(() => assertRecoveryAPostState(nonzero, { asset: candidateAsset, release: SERVICE_RELEASE, before }),
    /requires zero service_actions rows and zero non-null/);
  const different = structuredClone(after);
  different.service_commit = 'f'.repeat(40);
  assert.throws(() => assertRecoveryAPostState(different, { asset: candidateAsset, release: SERVICE_RELEASE, before }),
    /different Service artifact/);
});

test('Recovery-A authorization requires the separate operation, explicit flag, maintenance window and snapshot', () => {
  assert.equal(recoveryAAuthorization(recoveryEnv()).snapshot_identifier, 'anywear-beta-559-pre-recovery');
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ INFRA_OPERATION: 'migrate' })),
    /separate recover-service-0041 candidate operation, not migrate/);
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ RECOVERY_A_AUTHORIZED: '' })),
    /requires RECOVERY_A_AUTHORIZED=true/);
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ RECOVERY_A_MAINTENANCE_WINDOW_ID: '' })),
    /requires RECOVERY_A_MAINTENANCE_WINDOW_ID/);
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ RECOVERY_A_SNAPSHOT_IDENTIFIER: '' })),
    /requires RECOVERY_A_SNAPSHOT_IDENTIFIER/);
});

function rdsWorld(overrides = {}) {
  const host = 'beta.cluster.example';
  const snapshot = {
    DBClusterSnapshotIdentifier: 'anywear-beta-559-pre-recovery', Status: 'available',
    DBClusterIdentifier: 'beta-anywear-db', SnapshotType: 'manual', Engine: 'aurora-postgresql',
    SnapshotCreateTime: '2026-12-26T01:00:00.000Z', DBClusterSnapshotArn: 'arn:aws:rds:ap-east-1:650880818323:cluster-snapshot:anywear-beta-559-pre-recovery',
    ...overrides.snapshot,
  };
  const io = { async aws(args) {
    if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
      return { Stacks: [{ StackName: 'AnyWearPlatformStack-beta', StackStatus: 'UPDATE_COMPLETE',
        Outputs: [{ OutputKey: 'DatabaseHost', OutputValue: host }, { OutputKey: 'EcsClusterName', OutputValue: 'beta-anywear' }] }] };
    }
    if (args[0] === 'rds' && args[1] === 'describe-db-clusters') {
      return { DBClusters: [{ DBClusterIdentifier: 'beta-anywear-db', Endpoint: host, Engine: 'aurora-postgresql' }] };
    }
    if (args[0] === 'rds' && args[1] === 'describe-db-cluster-snapshots') {
      return { DBClusterSnapshots: [snapshot] };
    }
    throw new Error(`unexpected AWS call ${args.slice(0, 2).join(' ')}`);
  } };
  return io;
}

test('Recovery-A snapshot attestation must name an available snapshot of the Beta cluster created before the run', async () => {
  const inputs = { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' };
  const nowMs = Date.parse('2026-12-26T02:00:00.000Z');
  const verified = await verifyRecoveryASnapshot(rdsWorld(), inputs, { nowMs });
  assert.equal(verified.cluster_identifier, 'beta-anywear-db');
  await assert.rejects(verifyRecoveryASnapshot(rdsWorld({ snapshot: { Status: 'creating' } }), inputs, { nowMs }),
    /to be available; observed creating/);
  await assert.rejects(verifyRecoveryASnapshot(rdsWorld({ snapshot: { SnapshotCreateTime: '2026-12-26T03:00:00.000Z' } }),
    inputs, { nowMs }), /created no later than this run/);
  await assert.rejects(verifyRecoveryASnapshot(rdsWorld({ snapshot: { DBClusterIdentifier: 'other' } }), inputs, { nowMs }),
    /belongs to other, not beta-anywear-db/);
});

function recoveryHarness(overrides = {}) {
  const world = quiescenceWorld();
  const before = recoveryEvidence('before');
  const after = recoveryEvidence('after');
  const state = { evidence: { before, after }, launches: [], reads: [], ...overrides };
  return {
    io: world.io, state,
    readEvidence: async ({ phase }) => {
      state.reads.push(phase);
      if (phase === 'before') return structuredClone(state.evidence.before);
      if (phase === 'after-launch-error') return structuredClone(state.evidence.afterError ?? state.evidence.before);
      return structuredClone(state.evidence.after);
    },
    launch: async (io, { revision, inputs, asset, before: seen }) => {
      state.launches.push({ revision, inputs, asset, before: seen });
      return { task: 'stopped' };
    },
    verifySnapshot: async () => ({ snapshot_identifier: 'anywear-beta-559-pre-recovery' }),
  };
}

test('Recovery-A refuses without the explicit flag or Service interface before any AWS call', async () => {
  const { io, state, readEvidence, launch } = recoveryHarness();
  await assert.rejects(runRecoveryACandidate({
    io, env: recoveryEnv({ RECOVERY_A_AUTHORIZED: '' }), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence, launch,
  }), /requires RECOVERY_A_AUTHORIZED=true/);
  assert.deepEqual(state.launches, []);
  assert.deepEqual(state.reads, []);
  await assert.rejects(runRecoveryACandidate({
    io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
  }), /requires the Service-owned read-only evidence reader and exact one-shot launch interface/);
  assert.deepEqual(state.launches, []);
});

test('Recovery-A refuses quiescence failure and wrong baseline before the single launch', async () => {
  const scaled = recoveryHarness();
  scaled.io.aws = ((original) => async (args) => {
    if (args[0] === 'ecs' && args[1] === 'describe-services') {
      return { services: ['beta-anywear-api', 'beta-anywear-worker'].map((name) => ({
        serviceName: name, desiredCount: 1, runningCount: 1, pendingCount: 0 })) };
    }
    return original(args);
  })(scaled.io.aws);
  await assert.rejects(runRecoveryACandidate({
    io: scaled.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence: scaled.readEvidence, launch: scaled.launch, verifySnapshot: scaled.verifySnapshot,
  }), /Quiescence requires beta-anywear-api scaled to zero/);
  assert.deepEqual(scaled.state.launches, []);
  assert.deepEqual(scaled.state.reads, []);

  const baseline = recoveryHarness();
  baseline.state.evidence.before.journal.applied_schema_version = 34;
  await assert.rejects(runRecoveryACandidate({
    io: baseline.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence: baseline.readEvidence, launch: baseline.launch, verifySnapshot: baseline.verifySnapshot,
  }), /pre-state must be schema 35\/journal 42/);
  assert.deepEqual(baseline.state.launches, [], 'a wrong baseline launches nothing');
});

test('the authorized Recovery-A candidate launches exactly once and verifies 34/41 after success', async () => {
  const harness = recoveryHarness();
  const result = await runRecoveryACandidate({
    io: harness.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence: harness.readEvidence, launch: harness.launch, verifySnapshot: harness.verifySnapshot,
  });
  assert.equal(harness.state.launches.length, 1);
  assert.deepEqual(harness.state.launches[0].revision, { commit: SERVICE_COMMIT, digest: SERVICE_DIGEST });
  assert.equal(harness.state.launches[0].inputs.snapshot_identifier, 'anywear-beta-559-pre-recovery');
  assert.deepEqual(harness.state.reads, ['before', 'after']);
  assert.deepEqual(result.schema, { from: 35, to: 34 });
  assert.deepEqual(result.journal, { from: 42, to: 41 });
  assert.equal(result.one_shot.task, 'stopped');

  const postBad = recoveryHarness();
  postBad.state.evidence.after = structuredClone(recoveryEvidence('before'));
  await assert.rejects(runRecoveryACandidate({
    io: postBad.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence: postBad.readEvidence, launch: postBad.launch, verifySnapshot: postBad.verifySnapshot,
  }), /post-state must be schema 34\/journal 41/);
  assert.equal(postBad.state.launches.length, 1);
});

test('a failed Recovery-A launch with the pre-state intact reports rollback, and a committed 34/41 state is indeterminate', async () => {
  const rolledBack = recoveryHarness();
  await assert.rejects(runRecoveryACandidate({
    io: rolledBack.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence: rolledBack.readEvidence, verifySnapshot: rolledBack.verifySnapshot,
    launch: async () => { throw new Error('Service refused before commit'); },
  }), /still the schema-35\/journal-42 baseline \(transaction rolled back\): Service refused before commit/);
  assert.deepEqual(rolledBack.state.reads, ['before', 'after-launch-error']);

  const committed = recoveryHarness();
  committed.state.evidence.afterError = recoveryEvidence('after');
  await assert.rejects(runRecoveryACandidate({
    io: committed.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    readEvidence: committed.readEvidence, verifySnapshot: committed.verifySnapshot,
    launch: async () => { throw new Error('one-shot exited non-zero'); },
  }), (error) => error instanceof RecoveryAIndeterminateError && error.committed === true
    && /already schema 34\/journal 41/.test(error.message));
});
