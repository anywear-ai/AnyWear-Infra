import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CHECKPOINTER_LOCK_KEY, AGENT_CHECKPOINTER_ROLE_SEPARATION_WAIVER,
  AGENT_CHECKPOINTER_ROLES, validateAgentCheckpointerDeclaration,
} from '../../scripts/lib/agent-checkpointer-declaration.mjs';
import { loadAgentSchemaAsset, validateAgentSchemaAsset } from '../../scripts/lib/schema-asset.mjs';
import { runAgentSchemaGate } from '../../scripts/lib/agent-schema-gate.mjs';
import {
  CHECKPOINT_MEMORY_TUPLE, CHECKPOINT_ROLE_SEPARATION_WAIVER, CHECKPOINT_SETUP_CANDIDATE,
  RECOVERY_A_BASELINE_TAIL, RECOVERY_A_CANDIDATE, RECOVERY_A_CATALOG_EXPECTATION,
  RECOVERY_A_COMPLETED_RESULT, RECOVERY_A_EVIDENCE_RESULT,
  RECOVERY_A_EXIT, RECOVERY_A_INDETERMINATE_RESULT, RECOVERY_A_OK, RECOVERY_A_REFUSED_RESULT,
  RECOVERY_A_RETIRED_MIGRATION, RecoveryAIndeterminateError, AGENT_CHAT_TYPES_PATH,
  AGENT_SCHEMA8_TO_9, AGENT_SCHEMA9_COLLECTOR_SQL, AGENT_SCHEMA9_CUTOVER_CANDIDATE,
  AGENT_SCHEMA9_DRAIN_EVIDENCE_RECORD_TYPE,
  agentSchema9CutoverAuthorization, assertAgentSchema8To9CutoverGate, assertAgentSchema9Asset,
  assertAgentSchema9PostState, collectAgentSchema9CutoverEvidence, createAgentSchema9RdsDataQuery, runAgentSchema9CutoverCandidate,
  readAgentSchema9AppliedSchema, validateAgentSchema9DrainEvidence,
  assertAgentChatContractSource, assertAgentChatFloor, assertAgentChatHealth, assertAgentSchemaVersion,
  assertCheckpointDatabaseRoleSeparation, assertCheckpointMemoryCapabilities,
  assertCheckpointMaintenanceQuiescence, assertCheckpointSetupDeclaration,
  assertCheckpointSetupQuiescence, assertClientCompiledVersion,
  assertRecoveryACandidateAsset, assertRecoveryAPostSchema, assertRecoveryAPreservationValue,
  assertRecoveryAQuiescence, assertServiceGlobalFloor, assertServiceRecoveredSchema,
  checkpointMemoryTupleDeclaration, checkpointSetupAuthorization, parseReverse0041Stdout,
  recoveryAAuthorization, reverse0041PreservationDigest,
  runCheckpointSetupCandidate, runRecoveryACandidate, validateCheckpointMemoryDeclaration,
  validateReverse0041Evidence, validateReverse0041Result, verifyRecoveryASnapshot,
} from '../../scripts/lib/checkpoint-memory.mjs';
import { workflowOperations, operationRoles } from '../../scripts/lib/operation-boundaries.mjs';
import { agentCheckpointer } from '../support/agent-checkpointer.mjs';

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
    ['alternate runtime login', (declaration) => { declaration.roles.runtime.login = 'anywear_agent_runtime'; }],
    ['false DB-grant DML-only wording', (declaration) => { declaration.roles.runtime.schema_privileges = 'runtime_dml_only_login'; }],
    ['changed honest note', (declaration) => { declaration.roles.runtime.note = 'runtime DML-only DB role'; }],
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

test('the approved Option-A Beta deviation is recorded: shipped single-login roles pass, false claims refuse', () => {
  const verdict = assertCheckpointDatabaseRoleSeparation(agentCheckpointer());
  assert.equal(verdict.approved, true);
  assert.equal(verdict.shared_login, true);
  assert.equal(verdict.runtime_login, 'anywear_agent');
  assert.equal(verdict.migrate_login, 'anywear_agent');
  assert.equal(verdict.waived_verification_item, 'runtime role DML-only tests');
  assert.equal(verdict.decision, 'anywear-issue-559-option-a-beta-deviation');
  assert.match(verdict.limitation, /NOT DML-only at the PostgreSQL grant layer/);
  assert.deepEqual(verdict.runtime, { ddl: false, calls_setup: false });
  assert.deepEqual(verdict.migrate, { ddl: true, calls_setup: true });
  assert.equal(CHECKPOINT_ROLE_SEPARATION_WAIVER.approved, true);
  assert.equal(CHECKPOINT_ROLE_SEPARATION_WAIVER, AGENT_CHECKPOINTER_ROLE_SEPARATION_WAIVER);

  // A declaration that claims a DB-grant DML-only identity, invents another login
  // or changes the honest wording does not match the shipped artifact and refuses
  // in the shared validator itself.
  const claimed = agentCheckpointer();
  claimed.roles.runtime.schema_privileges = 'runtime_dml_only_login';
  assert.throws(() => assertCheckpointDatabaseRoleSeparation(claimed), /Invalid agent checkpointer roles\.runtime\.schema_privileges; runtime is NOT DB-grant DML-only/);
  const distinct = agentCheckpointer();
  distinct.roles.runtime.login = 'anywear_agent_runtime';
  assert.throws(() => assertCheckpointDatabaseRoleSeparation(distinct), /Invalid agent checkpointer roles\.runtime\.login; the approved Option-A Beta waiver fixes the single database-owner login anywear_agent/);
  const grantClaim = agentCheckpointer();
  grantClaim.roles.runtime.note += ' (DML-only DB role)';
  assert.throws(() => assertCheckpointDatabaseRoleSeparation(grantClaim), /Invalid agent checkpointer roles\.runtime\.note/);
  const flipped = agentCheckpointer();
  flipped.roles.runtime.ddl = true;
  assert.throws(() => assertCheckpointDatabaseRoleSeparation(flipped), /Invalid agent checkpointer roles\.runtime\.ddl/);
});

test('the approved single-login waiver is enforced by the shared sealed-artifact validator in every accepting path', async () => {
  const schemaAsset = (checkpointer) => ({
    schema_version: 1, record_type: 'anywear_agent_schema', current_version: 8, minimum_version: 8,
    minimum_migration_count: 1,
    journal: { version: '7', dialect: 'postgresql',
      entries: [{ idx: 0, version: '7', when: 1000, tag: '0000_agent_baseline', breakpoints: true }] },
    migrations: [{ id: '0000_agent_baseline', idx: 0, created_at: 1000, sha256: 'a'.repeat(64) }],
    checkpointer,
  });
  const alternateLogin = agentCheckpointer();
  alternateLogin.roles.runtime.login = 'anywear_agent_runtime';
  const falseDml = agentCheckpointer();
  falseDml.roles.runtime.schema_privileges = 'runtime_dml_only_login';
  const changedNote = agentCheckpointer();
  changedNote.roles.runtime.note = 'runtime DML-only DB role, separate from migrate';
  const changedMigrate = agentCheckpointer();
  changedMigrate.roles.migrate.schema_privileges = 'single_database_owner_login_runtime_code_dml_only';
  const cases = [
    ['alternate login', alternateLogin, /Invalid agent checkpointer roles\.runtime\.login/],
    ['false DB-grant DML-only wording', falseDml, /Invalid agent checkpointer roles\.runtime\.schema_privileges; runtime is NOT DB-grant DML-only/],
    ['changed honest note', changedNote, /Invalid agent checkpointer roles\.runtime\.note/],
    ['migrate privilege wording', changedMigrate, /Invalid agent checkpointer roles\.migrate\.schema_privileges/],
  ];
  for (const [label, declaration, pattern] of cases) {
    // 1. The shared sealed-artifact validator used by schema-asset consumers.
    assert.throws(() => validateAgentSchemaAsset(schemaAsset(declaration)), pattern, `${label}: validateAgentSchemaAsset`);
    // 2. The real file loader shared by agent-verify, prove-release-bytes and the
    //    deploy schema gate.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'checkpointer-waiver-'));
    try {
      await writeFile(path.join(directory, 'agent-schema.json'), `${JSON.stringify(schemaAsset(declaration))}\n`);
      await assert.rejects(loadAgentSchemaAsset(directory), pattern, `${label}: loadAgentSchemaAsset`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    // 3. The agent schema admission gate run by deploy-agent: refused as
    //    asset-invalid before any AWS probe is launched.
    let probes = 0;
    await assert.rejects(runAgentSchemaGate({
      io: { oneShotProbe: async () => { probes += 1; return {}; } },
      release: { agentCommit: 'c'.repeat(40), imageDigest: `sha256:${'d'.repeat(64)}` },
      loadAsset: async () => ({ asset: schemaAsset(declaration), sha256: 'e'.repeat(64) }),
    }), (error) => error.reason === 'asset-invalid' && pattern.test(error.message), `${label}: runAgentSchemaGate`);
    assert.equal(probes, 0, `${label}: the gate refused before any AWS call`);
  }
  // The exact shipped honest declaration is accepted by the shared validator.
  assert.deepEqual(validateAgentSchemaAsset(schemaAsset(agentCheckpointer())), schemaAsset(agentCheckpointer()));
});

// ---------------------------------------------------------------------------
// Tuple 28 / 28 / 27 and capability declarations.
// ---------------------------------------------------------------------------
test('the candidate tuple is 28/28/27, Agent schema 9, and old Client 26, Agent schema 8/v7 and Service 35 are refused', () => {
  const tuple = checkpointMemoryTupleDeclaration();
  assert.equal(tuple.client.compiled_version, 28);
  assert.equal(tuple.agent.chat_floor, 28);
  assert.equal(tuple.service.global_compiled_floor, 27);
  assert.equal(tuple.agent.schema_version, 9);
  assert.deepEqual([...tuple.quarantined.agent_schema_versions], [7, 8]);
  assert.equal(tuple.state, 'candidate-not-published-not-accepted');
  assert.ok(Object.isFrozen(CHECKPOINT_MEMORY_TUPLE));

  assert.equal(assertClientCompiledVersion(28), 28);
  assert.throws(() => assertClientCompiledVersion(26), /old v26 artifacts are quarantined/);
  assert.throws(() => assertClientCompiledVersion(27), /requires 28/);
  assert.equal(assertAgentChatFloor(28), 28);
  assert.throws(() => assertAgentChatFloor(27), /requires 28; old v7 callers are refused/);
  assert.equal(assertServiceGlobalFloor(27), 27);
  assert.throws(() => assertServiceGlobalFloor(26), /requires 27; old Client 26 \/ Agent v7/);
  assert.equal(assertAgentSchemaVersion(9), 9);
  assert.throws(() => assertAgentSchemaVersion(8), /requires schema 9 \(old schema 8 and v7 are quarantined\)/);
  assert.throws(() => assertAgentSchemaVersion(7), /requires schema 9/);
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
    (value) => { value.min_client_version = 27; },
    (value) => { delete value.min_client_version; },
    (value) => { value.durable_checkpoint.extra = true; },
  ]) {
    const altered = structuredClone(capabilities);
    mutate(altered);
    assert.throws(() => assertCheckpointMemoryCapabilities(altered), /capabilit|min_client_version|chat_protocol/);
  }
  assert.throws(() => assertCheckpointMemoryCapabilities(null), /Invalid checkpoint-memory capabilities/);
});

test('/chat/health keeps the Service global floor (27) and protocol/schema; chat floor 28 comes from capabilities', () => {
  const health = {
    status: 'ok', minimum_client_version: 27,
    service_contract: { api_commit: 'c'.repeat(40), client_version: 27 },
    chat_protocol: 'durable-checkpoint-v1', schema_version: 9,
  };
  assert.deepEqual(assertAgentChatHealth(health), health);

  // Health reports the Service global floor, equal to the sealed service contract
  // floor. It is not the chat-floor channel: 28 in health (while the sealed
  // contract says 27) is not accepted as the Agent chat floor.
  assert.throws(() => assertAgentChatHealth({ ...health, minimum_client_version: 28 }),
    /is not the sealed service_contract\.client_version 27; health reports the Service global floor, not the Agent chat floor 28/);
  assert.throws(() => assertAgentChatHealth({
    ...health, minimum_client_version: 26, service_contract: { ...health.service_contract, client_version: 26 },
  }), /Service global compiled floor 26 is refused: the checkpoint-memory candidate requires 27/);
  assert.throws(() => assertAgentChatHealth({ ...health, chat_protocol: 'durable-messages-v1' }),
    /chat_protocol durable-messages-v1 is not durable-checkpoint-v1/);
  assert.throws(() => assertAgentChatHealth({ ...health, schema_version: 8 }), /requires schema 9/);
  assert.throws(() => assertAgentChatHealth({ ...health, schema_version: 7 }), /requires schema 9/);
  assert.throws(() => assertAgentChatHealth({ ...health, status: 'unavailable' }), /agent chat health status/);
  const { chat_protocol: _noProtocol, ...withoutProtocol } = health;
  assert.throws(() => assertAgentChatHealth(withoutProtocol), /chat_protocol undefined is not durable-checkpoint-v1/);
  const { schema_version: _noSchema, ...withoutSchema } = health;
  assert.throws(() => assertAgentChatHealth(withoutSchema), /Invalid Agent schema version|requires schema 9/);
  const { service_contract: _noContract, ...withoutContract } = health;
  assert.throws(() => assertAgentChatHealth(withoutContract), /Invalid \/chat\/health service_contract/);

  // Correct pairing: health health.minimum_client_version 27 (Service global floor)
  // plus capabilities chat floor 28 passes.
  const capabilities = {
    chat_protocol: 'durable-checkpoint-v1', min_client_version: 28,
    durable_checkpoint: { version: 1, min_client_version: 28 },
    checkpoint_memory: { version: 1, min_client_version: 28 },
  };
  assert.deepEqual(assertCheckpointMemoryCapabilities(capabilities), capabilities);
  // Health 27 without capabilities chat floor 28 refuses (each lowered floor).
  for (const lowered of [
    { ...capabilities, min_client_version: 27 },
    { ...capabilities, durable_checkpoint: { version: 1, min_client_version: 27 } },
    { ...capabilities, checkpoint_memory: { version: 1, min_client_version: 27 } },
    { ...capabilities, durable_checkpoint: undefined },
    { ...capabilities, checkpoint_memory: undefined },
  ]) {
    assert.throws(() => assertCheckpointMemoryCapabilities(lowered), /capabilit|min_client_version|chat_protocol|fields/);
  }
});

const agentChatTypesSource = (floor = 28) => [
  "export const CHAT_PROTOCOL = 'durable-checkpoint-v1' as const;",
  `export const CHAT_MIN_CLIENT_VERSION = ${floor} as const;`,
  'export const DURABLE_CHECKPOINT_CAPABILITY = Object.freeze({ version: 1, min_client_version: CHAT_MIN_CLIENT_VERSION });',
  'export const CHECKPOINT_MEMORY_CAPABILITY = Object.freeze({ version: 1, min_client_version: CHAT_MIN_CLIENT_VERSION });',
].join('\n');

test('the Agent chat floor 28 is replayed from the sealed Agent commit source (src/chat/types.ts), not /chat/health', () => {
  const parsed = assertAgentChatContractSource(agentChatTypesSource());
  assert.equal(AGENT_CHAT_TYPES_PATH, 'src/chat/types.ts');
  assert.equal(parsed.chat_min_client_version, 28);
  assert.equal(parsed.chat_protocol, 'durable-checkpoint-v1');
  assert.equal(parsed.capabilities.min_client_version, 28);
  assert.equal(parsed.capabilities.durable_checkpoint.min_client_version, 28);
  assert.equal(parsed.capabilities.checkpoint_memory.min_client_version, 28);
  assert.throws(() => assertAgentChatContractSource(agentChatTypesSource(27)),
    /Agent chat floor 27 is refused: the checkpoint-memory candidate requires 28/);
  assert.throws(() => assertAgentChatContractSource(agentChatTypesSource(0)), /Agent chat floor 0 is refused/);
  assert.throws(() => assertAgentChatContractSource(''), /missing or unreadable/);
  assert.throws(() => assertAgentChatContractSource(agentChatTypesSource().replace('durable-checkpoint-v1', 'durable-messages-v1')),
    /exactly one anchored CHAT_PROTOCOL declaration; found 0/);
  assert.throws(() => assertAgentChatContractSource(agentChatTypesSource()
    .replace('export const CHAT_MIN_CLIENT_VERSION = 28 as const;\n', '')),
  /exactly one anchored CHAT_MIN_CLIENT_VERSION declaration; found 0/);
  assert.throws(() => assertAgentChatContractSource(agentChatTypesSource()
    .replace('version: 1, min_client_version: CHAT_MIN_CLIENT_VERSION });\n', 'version: 1, min_client_version: 24 });\n')),
  /exactly one anchored DURABLE_CHECKPOINT_CAPABILITY declaration; found 0/);
  assert.throws(() => assertAgentChatContractSource(
    `${agentChatTypesSource()}\nexport const CHAT_MIN_CLIENT_VERSION = 28 as const;`),
  /exactly one anchored CHAT_MIN_CLIENT_VERSION declaration; found 2/);
  // The actual source shape also tolerates CRLF files.
  const crlf = assertAgentChatContractSource(agentChatTypesSource().replace(/\n/g, '\r\n'));
  assert.equal(crlf.chat_min_client_version, 28);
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
  // The Service-owned Recovery-A entry point is the confirmed Service PR #218 CLI.
  assert.deepEqual([...RECOVERY_A_CANDIDATE.service_command], ['node', 'dist/reverse-0041.js']);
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
    declaration: agentCheckpointer(),
    probeReadiness: async () => { probeCalls += 1; return { result: 'missing' }; },
    launch: async () => { launches += 1; },
  }), /requires CHECKPOINT_SETUP_AUTHORIZED=true/);
  assert.deepEqual(world.calls, []);
  assert.equal(probeCalls, 0);
  assert.equal(launches, 0);
});

test('the setup candidate needs its read-only probe and quiescence before the single launch', async () => {
  const release = { releaseTag: `agent-artifacts-${'b'.repeat(40)}`, agentCommit: 'b'.repeat(40), imageDigest: `sha256:${'a'.repeat(64)}` };
  const world = quiescenceWorld();
  await assert.rejects(runCheckpointSetupCandidate({
    io: world.io, env: setupEnv(), release, declaration: agentCheckpointer(),
  }), /requires the Agent-declared read-only readiness probe/);
  assert.deepEqual(world.calls, [], 'no AWS read before the probe requirement is met');

  const scaled = quiescenceWorld();
  scaled.world.services['beta-anywear-agent'].desiredCount = 1;
  let probeCalls = 0;
  let launches = 0;
  await assert.rejects(runCheckpointSetupCandidate({
    io: scaled.io, env: setupEnv(), release, declaration: agentCheckpointer(),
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
    io: world.io, env: setupEnv(), release, declaration: agentCheckpointer(),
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
    io: notReady.io, env: setupEnv(), release, declaration: agentCheckpointer(),
    probeReadiness: async ({ phase }) => ({ result: phase === 'after' ? 'incomplete' : 'missing' }),
    launch: async () => { launchCount += 1; },
  }), /post-setup checkpoint readiness probe is not ready/);
  assert.equal(launchCount, 1);
});

// ---------------------------------------------------------------------------
// Recovery-A candidate gates and the real Service PR #218 stdout interface.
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

const md5 = (value) => createHash('md5').update(value).digest('hex');
// Service `computePreservationDigest` emits `${count(*)}:${md5(string_agg(h, ''))}`
// — a counted digest, never a bare hash — and an empty table is the literal `0:`
// (md5 of the empty aggregate is NULL, coalesced to the empty suffix).
const preservation = {
  users: `12:${md5('users-preserved-rows')}`,
  outfit_generations: `3:${md5('outfit-generations-preserved-rows')}`,
  async_tasks: '0:',
};
const serviceEvidenceDigest = (map) => createHash('sha256')
  .update(Object.keys(map).sort().map((table) => `${table}:${map[table]}`).join('\n')).digest('hex');
const preservationDigest = reverse0041PreservationDigest(preservation);

// Exact field names of the Service-owned `reverse_0041_evidence` record.
const evidenceRecord = (overrides = {}) => ({
  result: RECOVERY_A_EVIDENCE_RESULT,
  code: 'REVERSE_0041_EVIDENCE',
  service_commit: SERVICE_COMMIT,
  image_digest: SERVICE_DIGEST,
  snapshot_identifier: 'anywear-beta-559-pre-recovery',
  maintenance_window_id: '559-window-1',
  captured_at: '2026-12-26T01:00:00.000Z',
  schema_version: 35,
  journal_rows: 42,
  journal_row_0041: { id: 430, hash: RECOVERY_A_RETIRED_MIGRATION.hash,
    created_at: RECOVERY_A_RETIRED_MIGRATION.created_at },
  local_journal_length: 41,
  catalog: {
    table: 'service_actions', columns: 31, constraints: 8, indexes: 10,
    columns_total: 200, constraints_total: 300, indexes_total: 400, tables_total: 50,
    columns_digest: 'a'.repeat(64), constraints_digest: 'b'.repeat(64),
    indexes_digest: 'c'.repeat(64), tables_digest: 'd'.repeat(64),
  },
  counts: { service_actions_rows: 0, outfit_generations_service_action_links: 0,
    async_tasks_service_action_links: 0, legacy_action_tasks: 0, legacy_action_generations: 0 },
  active_work: { non_terminal_tasks: 2, active_generations: 1, reserved_upload_reservations: 1 },
  preservation: { ...preservation },
  preservation_digest: preservationDigest,
  ...overrides,
});
const completedResult = (evidence, overrides = {}) => ({
  result: RECOVERY_A_COMPLETED_RESULT,
  code: RECOVERY_A_OK,
  service_commit: evidence.service_commit,
  image_digest: evidence.image_digest,
  snapshot_identifier: evidence.snapshot_identifier,
  maintenance_window_id: evidence.maintenance_window_id,
  from_schema_version: 35,
  to_schema_version: 34,
  journal_rows_before: 42,
  journal_rows_after: 41,
  deleted_journal_id: evidence.journal_row_0041.id,
  preservation_digest: evidence.preservation_digest,
  ...overrides,
});
const refusedResult = (overrides = {}) => ({
  result: RECOVERY_A_REFUSED_RESULT, code: 'REVERSE_0041_ACTION_ROWS_PRESENT',
  reason: 'service_actions holds 1 row(s) in some status', changed: false, committed: false, ...overrides,
});
const indeterminateResult = (overrides = {}) => ({
  result: RECOVERY_A_INDETERMINATE_RESULT, code: 'REVERSE_0041_COMMIT_OUTCOME_UNKNOWN',
  reason: 'commit failed', changed: false, committed: true, ...overrides,
});
const stdoutOf = (...records) => `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
const postState = () => ({
  schema_version: 1, record_type: 'anywear_applied_schema',
  applied_schema_version: 34, journal_table_present: true, local_journal_length: 41,
  applied: appliedRows(candidateAsset, 41),
});

test('Recovery-A requires the sealed schema-34/journal-41 candidate; a schema-35 artifact refuses', () => {
  assert.deepEqual(assertRecoveryACandidateAsset(serviceAsset(41)), serviceAsset(41));
  assert.throws(() => assertRecoveryACandidateAsset(serviceAsset(42)),
    /requires the sealed schema-34\/journal-41 Service candidate.*schema-35\/journal-42 artifact is refused/);
  const carrying = structuredClone(candidateAsset);
  carrying.current_version = 35;
  assert.throws(() => assertRecoveryACandidateAsset(carrying), /requires the sealed schema-34\/journal-41/);
});

test('the service_command is now the exact Service PR #218 CLI and no dispatch path exists', () => {
  assert.deepEqual([...RECOVERY_A_CANDIDATE.service_command], ['node', 'dist/reverse-0041.js']);
  assert.equal(RECOVERY_A_CANDIDATE.family, 'migrate');
  assert.equal(RECOVERY_A_CANDIDATE.migration_lock_key, 2031001);
  assert.equal(RECOVERY_A_CANDIDATE.automatic, false);
  assert.equal(RECOVERY_A_CANDIDATE.dispatch, null);
  assert.deepEqual(RECOVERY_A_EXIT, { completed: 0, refused: 2, indeterminate: 3 });
  assert.deepEqual([...Object.values(RECOVERY_A_EXIT)], [0, 2, 3]);
});

test('reverse_0041_evidence is accepted only with the exact Service PR #218 fields and zero-count gates', () => {
  const evidence = evidenceRecord();
  assert.deepEqual(validateReverse0041Evidence(evidence, { release: SERVICE_RELEASE,
    inputs: { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' } }), evidence);
  assert.equal(evidence.active_work.non_terminal_tasks, 2, 'ordinary active work is recorded, not refused');

  const cases = [
    ['schema 34', (value) => { value.schema_version = 34; }, /must be schema 35 \/ journal 42/],
    ['41 rows', (value) => { value.journal_rows = 41; }, /must be schema 35 \/ journal 42/],
    ['local journal 42', (value) => { value.local_journal_length = 42; }, /must be schema 35 \/ journal 42/],
    ['wrong 0041 hash', (value) => { value.journal_row_0041.hash = 'e'.repeat(64); }, /journal_row_0041 is not the exact 0041_service_actions/],
    ['wrong 0041 created_at', (value) => { value.journal_row_0041.created_at += 1; }, /journal_row_0041 is not the exact 0041_service_actions/],
    ['action row', (value) => { value.counts.service_actions_rows = 1; }, /nonzero service_actions_rows=1/],
    ['generation link', (value) => { value.counts.outfit_generations_service_action_links = 1; }, /outfit_generations_service_action_links=1/],
    ['task link', (value) => { value.counts.async_tasks_service_action_links = 1; }, /async_tasks_service_action_links=1/],
    ['legacy task', (value) => { value.counts.legacy_action_tasks = 1; }, /legacy_action_tasks=1/],
    ['legacy generation', (value) => { value.counts.legacy_action_generations = 1; }, /legacy_action_generations=1/],
    ['catalog columns', (value) => { value.catalog.columns = 30; }, /exact 0041 additions: table service_actions, 31 columns, 8 constraints, 10 indexes/],
    ['catalog constraints', (value) => { value.catalog.constraints = 7; }, /exact 0041 additions/],
    ['catalog indexes', (value) => { value.catalog.indexes = 9; }, /exact 0041 additions/],
    ['catalog digest missing', (value) => { value.catalog.tables_digest = 'xyz'; }, /catalog\.tables_digest/],
    ['preservation digest', (value) => { value.preservation_digest = 'e'.repeat(64); }, /preservation map does not hash to preservation_digest/],
    ['bad captured_at', (value) => { value.captured_at = 'yesterday'; }, /captured_at/],
    ['extra top-level field', (value) => { value.extra = true; }, /reverse_0041_evidence fields/],
    ['different release', (value) => { value.service_commit = 'f'.repeat(40); }, /different Service artifact/],
    ['different snapshot', (value) => { value.snapshot_identifier = 'other-snapshot'; }, /different snapshot or maintenance window/],
  ];
  for (const [label, mutate, pattern] of cases) {
    const value = structuredClone(evidence);
    mutate(value);
    assert.throws(() => validateReverse0041Evidence(value, { release: SERVICE_RELEASE,
      inputs: { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' } }), pattern, label);
  }
});

test('the Service preservation map is accepted only in its real counted-digest form count:md5', () => {
  // Fixture is Service-shaped: counted md5 digests, with the zero-row literal `0:`.
  assert.match(preservation.users, /^12:[0-9a-f]{32}$/);
  assert.equal(preservation.async_tasks, '0:');
  assert.equal(reverse0041PreservationDigest(preservation), serviceEvidenceDigest(preservation));
  assert.equal(assertRecoveryAPreservationValue('0:', 'empty'), '0:');
  for (const [label, value, pattern] of [
    ['bare 64-hex hash', '1'.repeat(64), /expected the Service counted digest <rowcount>:<md5hex>, not a bare hash/],
    ['bare md5', '2'.repeat(32), /counted digest/],
    ['zero rows with digest', `0:${'3'.repeat(32)}`, /zero-row table has an empty digest suffix/],
    ['rows without digest', '4:', /non-empty table needs its 32-hex md5 suffix/],
    ['short digest', '4:abcd', /counted digest|non-empty table needs its 32-hex md5 suffix/],
    ['uppercase digest', `4:${'A'.repeat(32)}`, /counted digest/],
    ['negative count', `-1:${'a'.repeat(32)}`, /counted digest/],
    ['not a string', 12, /Invalid Recovery-A preservation value/],
  ]) {
    assert.throws(() => assertRecoveryAPreservationValue(value, label), pattern, label);
  }
  // The real counted:md5 map passes the evidence validator end to end.
  assert.deepEqual(validateReverse0041Evidence(evidenceRecord()), evidenceRecord());
  // A bare-hash fixture (the earlier invented shape) refuses.
  const bare = evidenceRecord({ preservation: { users: '1'.repeat(64) } });
  assert.throws(() => validateReverse0041Evidence(bare), /Invalid Recovery-A preservation value for users/);
  // Changing a counted digest without changing preservation_digest refuses.
  const changed = evidenceRecord();
  changed.preservation.users = `13:${md5('users-preserved-rows')}`;
  assert.throws(() => validateReverse0041Evidence(changed), /preservation map does not hash to preservation_digest/);
});

test('stdout parsing allows evidence + one result or a lone refusal, and refuses every other shape', () => {
  const evidence = evidenceRecord();
  const completed = completedResult(evidence);
  const refused = refusedResult();
  const parsed = parseReverse0041Stdout(stdoutOf(evidence, completed));
  assert.deepEqual(parsed.evidence, evidence);
  assert.deepEqual(parsed.result, completed);
  const refusedOnly = parseReverse0041Stdout(`${JSON.stringify(refused)}\n`);
  assert.equal(refusedOnly.evidence, null);
  assert.deepEqual(refusedOnly.result, refused);

  for (const [label, value, pattern] of [
    ['empty', '', /carried no result line/],
    ['three lines', stdoutOf(evidence, completed, refused), /carried 3 lines; only one evidence and one result/],
    ['result before evidence', stdoutOf(completed, evidence), /must print reverse_0041_evidence before its single result/],
    ['evidence alone', stdoutOf(evidence), /evidence with no result line/],
    ['not JSON', `${JSON.stringify(evidence)}\nnot json\n`, /line 2 is not one canonical JSON line/],
    ['not an object', `${JSON.stringify(evidence)}\n[1]\n`, /line 2 is not a JSON object/],
  ]) {
    assert.throws(() => parseReverse0041Stdout(value), pattern, label);
  }
});

test('the completed result binds the evidence identity, deleted row and preservation digest; exit codes must match', () => {
  const evidence = evidenceRecord();
  const completed = completedResult(evidence);
  assert.equal(validateReverse0041Result(completed, { exitCode: 0, release: SERVICE_RELEASE,
    inputs: { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' }, evidence }), 'completed');
  assert.throws(() => validateReverse0041Result(completed, { exitCode: 0, release: SERVICE_RELEASE,
    inputs: { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' } }),
  /completed requires the preceding reverse_0041_evidence line/);
  assert.throws(() => validateReverse0041Result(completed, { exitCode: 1, release: SERVICE_RELEASE,
    inputs: { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' }, evidence }),
  /completed requires exit 0, observed 1/);
  for (const [label, mutate, pattern] of [
    ['wrong code', (value) => { value.code = 'REVERSE_0041_OK '; }, /completed code/],
    ['wrong rows', (value) => { value.journal_rows_before = 41; }, /exact 35\/42 → 34\/41 transition/],
    ['wrong deleted id', (value) => { value.deleted_journal_id = 431; }, /deleted_journal_id does not equal/],
    ['wrong preservation digest', (value) => { value.preservation_digest = 'e'.repeat(64); }, /preservation_digest differs/],
    ['extra field', (value) => { value.extra = true; }, /reverse_0041_completed fields/],
    ['wrong snapshot', (value) => { value.snapshot_identifier = 'other'; }, /does not name the same Service artifact, snapshot and maintenance window/],
  ]) {
    const value = structuredClone(completed);
    mutate(value);
    assert.throws(() => validateReverse0041Result(value, { exitCode: 0, release: SERVICE_RELEASE,
      inputs: { snapshot_identifier: 'anywear-beta-559-pre-recovery', maintenance_window_id: '559-window-1' }, evidence }), pattern, label);
  }
  const refused = refusedResult();
  assert.equal(validateReverse0041Result(refused, { exitCode: 2 }), 'refused');
  assert.throws(() => validateReverse0041Result(refused, { exitCode: 0 }), /reverse_0041_refused requires exit 2/);
  assert.throws(() => validateReverse0041Result({ ...refused, committed: true }, { exitCode: 2 }), /committed must be false/);
  assert.throws(() => validateReverse0041Result({ ...refused, changed: true }, { exitCode: 2 }), /changed must be false/);
  const indeterminate = indeterminateResult();
  assert.equal(validateReverse0041Result(indeterminate, { exitCode: 3 }), 'indeterminate');
  assert.throws(() => validateReverse0041Result(indeterminate, { exitCode: 0 }), /requires exit 3/);
  assert.throws(() => validateReverse0041Result({ ...indeterminate, committed: false }, { exitCode: 3 }), /committed must be true/);
  assert.throws(() => validateReverse0041Result({ ...refused, result: 'reverse_0041_done' }, { exitCode: 2 }), /Unknown Recovery-A result/);
});

test('the post-state read-only record must be exact schema 34/journal 41 with every row matching the candidate', () => {
  const post = postState();
  assert.deepEqual(assertRecoveryAPostSchema(post, { asset: candidateAsset }), post);
  const wrongVersion = { ...structuredClone(post), applied_schema_version: 35 };
  assert.throws(() => assertRecoveryAPostSchema(wrongVersion, { asset: candidateAsset }), /post-state must be the read-only applied schema record schema 34\/journal 41/);
  const wrongRow = structuredClone(post);
  wrongRow.applied[0].hash = 'e'.repeat(64);
  assert.throws(() => assertRecoveryAPostSchema(wrongRow, { asset: candidateAsset }), /post-state applied journal row 0 does not match the sealed candidate migration/);
  const short = structuredClone(post);
  short.applied.pop();
  assert.throws(() => assertRecoveryAPostSchema(short, { asset: candidateAsset }), /post-state must be the read-only applied schema record schema 34\/journal 41/);
});

test('Recovery-A authorization requires the separate operation, explicit flag and non-empty Service confirmation values', () => {
  assert.equal(recoveryAAuthorization(recoveryEnv()).snapshot_identifier, 'anywear-beta-559-pre-recovery');
  assert.equal(recoveryAAuthorization(recoveryEnv({ RECOVERY_A_MAINTENANCE_WINDOW_ID: ' 559-window-1 ' })).maintenance_window_id, '559-window-1');
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ INFRA_OPERATION: 'migrate' })),
    /separate recover-service-0041 candidate operation, not migrate/);
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ RECOVERY_A_AUTHORIZED: '' })),
    /requires RECOVERY_A_AUTHORIZED=true/);
  assert.throws(() => recoveryAAuthorization(recoveryEnv({ RECOVERY_A_MAINTENANCE_WINDOW_ID: '   ' })),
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

function recoveryHarness({ outcome, post } = {}) {
  const world = quiescenceWorld();
  const evidence = evidenceRecord();
  const state = { launches: [], postReads: 0 };
  const defaultOutcome = { exitCode: 0, stdout: stdoutOf(evidence, completedResult(evidence)) };
  return {
    io: world.io, state,
    launch: async (io, argument) => { state.launches.push(argument); return outcome ?? defaultOutcome; },
    readPostState: async () => { state.postReads += 1; return post ?? postState(); },
    verifySnapshot: async () => ({ snapshot_identifier: 'anywear-beta-559-pre-recovery' }),
  };
}

test('Recovery-A refuses without the explicit flag or Service launch before any AWS call', async () => {
  const harness = recoveryHarness();
  await assert.rejects(runRecoveryACandidate({
    io: harness.io, env: recoveryEnv({ RECOVERY_A_AUTHORIZED: '' }), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: harness.launch, readPostState: harness.readPostState, verifySnapshot: harness.verifySnapshot,
  }), /requires RECOVERY_A_AUTHORIZED=true/);
  assert.deepEqual(harness.state.launches, []);
  assert.equal(harness.state.postReads, 0);
  await assert.rejects(runRecoveryACandidate({
    io: harness.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
  }), /requires the Service-owned one-shot launch returning \{exitCode, stdout\}; refusing with nothing launched/);
  assert.deepEqual(harness.state.launches, []);
});

test('Recovery-A refuses quiescence failure before the single launch', async () => {
  const harness = recoveryHarness();
  harness.io.aws = ((original) => async (args) => {
    if (args[0] === 'ecs' && args[1] === 'describe-services') {
      return { services: ['beta-anywear-api', 'beta-anywear-worker'].map((name) => ({
        serviceName: name, desiredCount: 1, runningCount: 1, pendingCount: 0 })) };
    }
    return original(args);
  })(harness.io.aws);
  await assert.rejects(runRecoveryACandidate({
    io: harness.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: harness.launch, readPostState: harness.readPostState, verifySnapshot: harness.verifySnapshot,
  }), /Quiescence requires beta-anywear-api scaled to zero/);
  assert.deepEqual(harness.state.launches, []);
  assert.equal(harness.state.postReads, 0);

  const bad = recoveryHarness();
  bad.launch = async (io, argument) => { bad.state.launches.push(argument); throw new Error('launcher failed'); };
  await assert.rejects(runRecoveryACandidate({
    io: bad.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: bad.launch, readPostState: bad.readPostState, verifySnapshot: bad.verifySnapshot,
  }), /launch threw before returning stdout\/exit evidence; no success is claimed/);
  assert.equal(bad.state.postReads, 0);
});

test('the authorized Recovery-A candidate launches the exact Service CLI once and requires the read-only 34/41 post-state', async () => {
  const harness = recoveryHarness();
  const result = await runRecoveryACandidate({
    io: harness.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: harness.launch, readPostState: harness.readPostState, verifySnapshot: harness.verifySnapshot,
  });
  assert.equal(harness.state.launches.length, 1);
  assert.deepEqual([...harness.state.launches[0].command], ['node', 'dist/reverse-0041.js']);
  assert.deepEqual(harness.state.launches[0].revision, { commit: SERVICE_COMMIT, digest: SERVICE_DIGEST });
  assert.deepEqual(harness.state.launches[0].inputs, {
    operation: 'recover-service-0041', maintenance_window_id: '559-window-1',
    snapshot_identifier: 'anywear-beta-559-pre-recovery' });
  assert.equal(harness.state.postReads, 1);
  assert.deepEqual(result.schema, { from: 35, to: 34 });
  assert.deepEqual(result.journal, { from: 42, to: 41 });
  assert.equal(result.exit_code, 0);
  assert.equal(result.result.code, 'REVERSE_0041_OK');
  assert.equal(result.evidence.preservation_digest, result.result.preservation_digest);
  assert.equal(result.post_state.applied_schema_version, 34);

  // A completed result without the read-only post-state check is never success.
  const noPost = recoveryHarness();
  await assert.rejects(runRecoveryACandidate({
    io: noPost.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: noPost.launch, verifySnapshot: noPost.verifySnapshot,
  }), /no read-only post-state schema verification; refusing to report success/);

  // Post-state still schema 35/42 refuses.
  const post35 = recoveryHarness({ post: { ...postState(), applied_schema_version: 35 } });
  await assert.rejects(runRecoveryACandidate({
    io: post35.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: post35.launch, readPostState: post35.readPostState, verifySnapshot: post35.verifySnapshot,
  }), /post-state must be the read-only applied schema record schema 34\/journal 41/);

  // Evidence with a nonzero action row can never be accepted, even with exit 0.
  const evidence = evidenceRecord();
  evidence.counts.service_actions_rows = 1;
  const nonzero = recoveryHarness({ outcome: { exitCode: 0, stdout: stdoutOf(evidence, completedResult(evidence)) } });
  await assert.rejects(runRecoveryACandidate({
    io: nonzero.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: nonzero.launch, readPostState: nonzero.readPostState, verifySnapshot: nonzero.verifySnapshot,
  }), /nonzero service_actions_rows=1/);
  assert.equal(nonzero.state.postReads, 0);
});

test('a Service refusal is not success and an indeterminate result is never reported as success', async () => {
  // Service's row/link/legacy/catalog gates refuse before the evidence line:
  // stdout is only the result line with exit 2.
  const refused = recoveryHarness({ outcome: { exitCode: 2, stdout: stdoutOf(refusedResult()) } });
  await assert.rejects(runRecoveryACandidate({
    io: refused.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: refused.launch, readPostState: refused.readPostState, verifySnapshot: refused.verifySnapshot,
  }), /Recovery-A refused before any change \(exit 2, REVERSE_0041_ACTION_ROWS_PRESENT\): service_actions holds 1 row\(s\) in some status; changed=false committed=false; zero DDL ran/);
  assert.equal(refused.state.postReads, 0);

  const evidence = evidenceRecord();
  const indeterminate = recoveryHarness({
    outcome: { exitCode: 3, stdout: stdoutOf(evidence, indeterminateResult()) },
  });
  await assert.rejects(runRecoveryACandidate({
    io: indeterminate.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: indeterminate.launch, readPostState: indeterminate.readPostState, verifySnapshot: indeterminate.verifySnapshot,
  }), (error) => error instanceof RecoveryAIndeterminateError && error.committed === true
    && /Recovery-A indeterminate \(exit 3, REVERSE_0041_COMMIT_OUTCOME_UNKNOWN\)/.test(error.message));
  assert.equal(indeterminate.state.postReads, 0);

  // Exit code/result disagreement refuses.
  const mismatch = recoveryHarness({ outcome: { exitCode: 2, stdout: stdoutOf(evidence, completedResult(evidence)) } });
  await assert.rejects(runRecoveryACandidate({
    io: mismatch.io, env: recoveryEnv(), release: SERVICE_RELEASE, asset: candidateAsset,
    launch: mismatch.launch, readPostState: mismatch.readPostState, verifySnapshot: mismatch.verifySnapshot,
  }), /reverse_0041_completed requires exit 0, observed 2/);
  assert.equal(mismatch.state.postReads, 0);
});

test('the remaining candidate helpers are directly covered: declaration re-check, setup declaration, quiescence aliases and constants', async () => {
  assert.deepEqual(validateCheckpointMemoryDeclaration(agentCheckpointer()), agentCheckpointer());
  const wrongRole = agentCheckpointer();
  wrongRole.roles.runtime.login = 'anywear_agent_runtime';
  assert.throws(() => validateCheckpointMemoryDeclaration(wrongRole), /Invalid agent checkpointer roles\.runtime\.login/);

  assert.deepEqual(assertCheckpointSetupDeclaration(agentCheckpointer()), agentCheckpointer());
  const wrongSetup = agentCheckpointer();
  wrongSetup.setup_entrypoint = ['node', 'dist/agent-checkpoint-setup.js'];
  assert.throws(() => assertCheckpointSetupDeclaration(wrongSetup), /Invalid agent checkpointer setup_entrypoint/);
  assert.throws(() => assertCheckpointSetupDeclaration(wrongRole), /Invalid agent checkpointer roles\.runtime\.login/);

  assert.equal(assertCheckpointSetupQuiescence, assertCheckpointMaintenanceQuiescence);
  assert.equal(assertRecoveryAQuiescence, assertCheckpointMaintenanceQuiescence);
  const setupWorld = quiescenceWorld();
  assert.equal((await assertCheckpointSetupQuiescence(setupWorld.io)).running_tasks, 0);
  const recoveryWorld = quiescenceWorld();
  assert.equal((await assertRecoveryAQuiescence(recoveryWorld.io)).running_tasks, 0);

  assert.equal(RECOVERY_A_BASELINE_TAIL, '0040_weather_snapshot_cache_leases');
  assert.deepEqual({ ...RECOVERY_A_CATALOG_EXPECTATION },
    { table: 'service_actions', columns: 31, constraints: 8, indexes: 10 });
});

// ---------------------------------------------------------------------------
// A2 follow-up: Agent schema 8 → 9 writer-drain/cutover gate.
// ---------------------------------------------------------------------------
const agentSchema9Asset = (overrides = {}) => {
  const migrations = Array.from({ length: 9 }, (_, index) => ({
    id: index === 8 ? '0008_reply_checkpoint_pointers'
      : index === 0 ? '0000_agent_baseline' : `000${index}_agent_migration_${index}`,
    idx: index, created_at: 1000 + index * 10, sha256: hex(index),
  }));
  return {
    schema_version: 1, record_type: 'anywear_agent_schema', current_version: 9, minimum_version: 9,
    minimum_migration_count: 9,
    journal: { version: '7', dialect: 'postgresql',
      entries: migrations.map((migration) => ({ idx: migration.idx, version: '7',
        when: migration.created_at, tag: migration.id, breakpoints: true })) },
    migrations,
    checkpointer: agentCheckpointer(),
    ...overrides,
  };
};
const agentAppliedRows = (asset, count) => asset.migrations.slice(0, count).map((migration) => ({
  id: migration.idx + 1, hash: migration.sha256, created_at: migration.created_at, tag: migration.id,
}));
const agentApplied8 = (asset) => ({
  schema_version: 1, record_type: 'anywear_applied_schema', applied_schema_version: 8,
  journal_table_present: true, applied: agentAppliedRows(asset, 8), local_journal_length: 9,
});
const agentApplied9 = (asset) => ({
  schema_version: 1, record_type: 'anywear_applied_schema', applied_schema_version: 9,
  journal_table_present: true, applied: agentAppliedRows(asset, 9), local_journal_length: 9,
});
const a2Quiescence = () => ({ running_tasks: 0, services: { scaled_to_zero: true } });
const a2Drain = (overrides = {}) => ({
  schema_version: 1, record_type: AGENT_SCHEMA9_DRAIN_EVIDENCE_RECORD_TYPE,
  agent_commit: 'a'.repeat(40), image_digest: `sha256:${'b'.repeat(64)}`,
  applied_schema_version: 8, applied_journal_length: 8,
  pending_reply_attempts: 0, running_reply_attempts: 0,
  captured_at: '2026-12-27T01:00:00.000Z', ...overrides,
});
const a2Release = { releaseTag: `agent-artifacts-${'c'.repeat(40)}`, agentCommit: 'c'.repeat(40),
  imageDigest: `sha256:${'d'.repeat(64)}` };
const a2CutoverEnv = (overrides = {}) => ({
  INFRA_OPERATION: 'cutover-agent-schema9',
  AGENT_SCHEMA9_CUTOVER_AUTHORIZED: 'true',
  AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID: '559-cutover-window',
  ...overrides,
});

test('the A2 tuple accepts only the 9/9/9 schema-9 asset with a 9-entry journal and refuses schema 8', () => {
  assert.equal(AGENT_SCHEMA8_TO_9.from_schema_version, 8);
  assert.equal(AGENT_SCHEMA8_TO_9.to_schema_version, 9);
  assert.deepEqual([...AGENT_SCHEMA8_TO_9.added_columns],
    ['claim_checkpoint_id', 'candidate_checkpoint_id']);
  assert.deepEqual(assertAgentSchema9Asset(agentSchema9Asset()), agentSchema9Asset());

  const schema8 = agentSchema9Asset();
  schema8.current_version = 8;
  schema8.minimum_version = 8;
  schema8.minimum_migration_count = 8;
  schema8.migrations.pop();
  schema8.journal.entries.pop();
  assert.throws(() => assertAgentSchema9Asset(schema8),
    /Agent schema asset is not the A2 schema-9 tuple: current 8, minimum 8, minimum_migration_count 8, migrations 8, journal entries 8; expected 9\/9\/9\/9\/9. Old schema-8 artifacts are refused/);

  for (const [label, mutate, pattern] of [
    ['minimum 8', (asset) => { asset.minimum_version = 8; }, /not the A2 schema-9 tuple/],
    ['minimum_migration_count 8', (asset) => { asset.minimum_migration_count = 8; },
      /whole journal|schema-9 tuple/],
    ['8 migrations', (asset) => { asset.migrations.pop(); asset.journal.entries.pop(); },
      /schema-9 tuple|journal/],
    ['7-way current version', (asset) => { asset.current_version = 7; asset.minimum_version = 7; },
      /schema-9 tuple|invalid/i],
    ['no checkpointer', (asset) => { delete asset.checkpointer; }, /Invalid agent schema asset fields/],
  ]) {
    const altered = agentSchema9Asset();
    mutate(altered);
    assert.throws(() => assertAgentSchema9Asset(altered), pattern, label);
  }
});

test('the A2 writer-drain gate accepts only the exact schema-8 prefix, zero pending/running attempts and quiescence', () => {
  const asset = agentSchema9Asset();
  const deployed = { agentCommit: 'a'.repeat(40), imageDigest: `sha256:${'b'.repeat(64)}` };
  const gate = (overrides = {}) => assertAgentSchema8To9CutoverGate({
    asset, applied: agentApplied8(asset), drain: a2Drain(), quiescence: a2Quiescence(), deployed, ...overrides,
  });
  const accepted = gate();
  assert.deepEqual(accepted.schema, { from: 8, to: 9 });
  assert.deepEqual(accepted.journal, { from: 8, to: 9 });
  assert.deepEqual(accepted.drained_reply_attempts, { pending: 0, running: 0 });
  assert.deepEqual(accepted.old_binary,
    { agent_commit: deployed.agentCommit, image_digest: deployed.imageDigest });

  const cases = [
    ['already schema 9', { applied: agentApplied9(asset) }, /requires the pre-cutover schema 8 applied record.*Any schema mismatch refuses/],
    ['applied schema 7', { applied: { ...agentApplied8(asset), applied_schema_version: 7 } },
      /requires the pre-cutover schema 8 applied record/],
    ['only 7 applied rows', { applied: { ...agentApplied8(asset), applied: agentAppliedRows(asset, 7) } },
      /requires the pre-cutover schema 8 applied record/],
    ['local journal 8', { applied: { ...agentApplied8(asset), local_journal_length: 8 } },
      /requires the pre-cutover schema 8 applied record/],
    ['absent journal table', { applied: { ...agentApplied8(asset), journal_table_present: false, applied: [] } },
      /requires the pre-cutover schema 8 applied record/],
    ['prefix row mismatch', { applied: { ...agentApplied8(asset), applied: agentAppliedRows(asset, 8).map((row, index) => index === 0 ? { ...row, hash: 'e'.repeat(64) } : row) } },
      /applied journal row 0 does not match the sealed schema-9 candidate migration/],
    ['pending reply attempt', { drain: a2Drain({ pending_reply_attempts: 1 }) },
      /requires no active\/pending reply attempts owned by an old schema-8 binary: pending 1, running 0/],
    ['running reply attempt', { drain: a2Drain({ running_reply_attempts: 1 }) },
      /requires no active\/pending reply attempts owned by an old schema-8 binary: pending 0, running 1/],
    ['drain evidence schema 9', { drain: a2Drain({ applied_schema_version: 9 }) },
      /must be the pre-cutover applied schema 8\/journal 8/],
    ['drain evidence journal 9', { drain: a2Drain({ applied_journal_length: 9 }) },
      /must be the pre-cutover applied schema 8\/journal 8/],
    ['old binary identity mismatch', { deployed: { ...deployed, agentCommit: 'e'.repeat(40) } },
      /does not name the currently deployed old schema-8 Agent binary/],
    ['running task during drain', { quiescence: { running_tasks: 1, services: { scaled_to_zero: true } } },
      /requires proven old-writer quiescence/],
    ['services not scaled to zero', { quiescence: { running_tasks: 0, services: { scaled_to_zero: false } } },
      /requires proven old-writer quiescence/],
    ['no quiescence', { quiescence: undefined }, /requires proven old-writer quiescence/],
    ['unknown drain record', { drain: a2Drain({ record_type: 'other' }) },
      /Unknown Agent schema-9 drain evidence record/],
    ['bad drain captured_at', { drain: a2Drain({ captured_at: 'yesterday' }) }, /captured_at/],
    ['drain record extra field', { drain: { ...a2Drain(), extra: true } }, /drain evidence fields/],
  ];
  for (const [label, overrides, pattern] of cases) {
    assert.throws(() => gate(overrides), pattern, label);
  }
  const missingField = a2Drain();
  delete missingField.pending_reply_attempts;
  assert.throws(() => gate({ drain: missingField }), /drain evidence fields/);
  assert.equal(validateAgentSchema9DrainEvidence(a2Drain()).pending_reply_attempts, 0);
});

test('the A2 post-state must be the exact 9-entry schema-9 applied record', () => {
  const asset = agentSchema9Asset();
  assert.deepEqual(assertAgentSchema9PostState(agentApplied9(asset), { asset }), agentApplied9(asset));
  assert.throws(() => assertAgentSchema9PostState(agentApplied8(asset), { asset }),
    /post-state must be applied schema 9 with 9 applied rows and local_journal_length 9/);
  const short = agentApplied9(asset);
  short.applied.pop();
  assert.throws(() => assertAgentSchema9PostState(short, { asset }), /post-state must be applied schema 9/);
  const changed = agentApplied9(asset);
  changed.applied[8].hash = 'e'.repeat(64);
  assert.throws(() => assertAgentSchema9PostState(changed, { asset }),
    /post-state applied journal row 8 does not match the sealed candidate migration/);
});

test('the A2 schema-9 cutover is a separately authorized candidate with no dispatch path', async () => {
  assert.equal(AGENT_SCHEMA9_CUTOVER_CANDIDATE.operation, 'cutover-agent-schema9');
  assert.equal(AGENT_SCHEMA9_CUTOVER_CANDIDATE.automatic, false);
  assert.equal(AGENT_SCHEMA9_CUTOVER_CANDIDATE.dispatch, null);
  const workflow = await readFile(new URL('../../.github/workflows/mutate.yml', import.meta.url), 'utf8');
  assert.equal(workflow.includes('cutover-agent-schema9'), false);
  assert.equal(Object.values(workflowOperations).flat().includes('cutover-agent-schema9'), false);
  assert.equal(Object.hasOwn(operationRoles, 'cutover-agent-schema9'), false);
  assert.equal(agentSchema9CutoverAuthorization(a2CutoverEnv()).maintenance_window_id, '559-cutover-window');
  assert.throws(() => agentSchema9CutoverAuthorization(a2CutoverEnv({ INFRA_OPERATION: 'deploy-agent' })),
    /separate cutover-agent-schema9 candidate operation, not deploy-agent/);
  assert.throws(() => agentSchema9CutoverAuthorization(a2CutoverEnv({ AGENT_SCHEMA9_CUTOVER_AUTHORIZED: '' })),
    /requires AGENT_SCHEMA9_CUTOVER_AUTHORIZED=true/);
  assert.throws(() => agentSchema9CutoverAuthorization(a2CutoverEnv({ AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID: '' })),
    /requires AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID/);
});

const A2_OLD_COMMIT = 'a'.repeat(40);
const A2_OLD_IMAGE = `sha256:${'b'.repeat(64)}`;
const a2ExpectedOld = () => ({ agentCommit: A2_OLD_COMMIT, imageDigest: A2_OLD_IMAGE });
const a2RawJournalRows = (asset, count) => asset.migrations.slice(0, count).map((migration, index) => ({
  id: index + 1, hash: migration.sha256, created_at: migration.created_at,
}));
function a2CollectorWorld() {
  const base = quiescenceWorld();
  base.world.stacks['AnyWearAgentRuntimeStack-beta'].Parameters = [
    { ParameterKey: 'AgentCommitSha', ParameterValue: A2_OLD_COMMIT },
    { ParameterKey: 'AgentImageDigest', ParameterValue: A2_OLD_IMAGE },
  ];
  return base;
}
function a2CollectorDatabase(asset, { applied = 8, pending = 0, running = 0, present = true } = {}) {
  const state = {
    present, rows: a2RawJournalRows(asset, applied), pending, running, calls: [],
  };
  const query = async (sql) => {
    state.calls.push(sql);
    if (sql === AGENT_SCHEMA9_COLLECTOR_SQL.journalRelation) return [{ present: state.present }];
    if (sql === AGENT_SCHEMA9_COLLECTOR_SQL.journalRows) return state.rows.map((row) => ({ ...row }));
    if (sql === AGENT_SCHEMA9_COLLECTOR_SQL.replyAttemptCounts) {
      return [{ pending: state.pending, running: state.running }];
    }
    throw new Error(`unexpected collector SQL: ${sql}`);
  };
  return { state, query };
}
const a2Clock = (start = 1_800_000_000_000) => {
  let time = start;
  return () => { time += 1000; return time; };
};

test('the Infra-owned collector performs the real quiescence, metadata and SQL reads and builds drain evidence only after drain', async () => {
  const asset = agentSchema9Asset();
  const world = a2CollectorWorld();
  const db = a2CollectorDatabase(asset);
  const collected = await collectAgentSchema9CutoverEvidence({
    io: world.io, asset, expectedDeployed: a2ExpectedOld(), query: db.query, now: a2Clock(),
  });
  assert.deepEqual(collected.drain, a2Drain({ captured_at: collected.captured_at }));
  assert.equal(collected.applied.applied_schema_version, 8);
  assert.equal(collected.applied.applied.length, 8);
  assert.deepEqual(collected.deployed, a2ExpectedOld());
  assert.ok(Date.parse(collected.observed_quiescent_at) <= Date.parse(collected.captured_at));
  assert.ok(Date.parse(collected.captured_at) <= Date.parse(collected.quiescence_held_at));
  assert.deepEqual(db.state.calls, [
    AGENT_SCHEMA9_COLLECTOR_SQL.journalRelation,
    AGENT_SCHEMA9_COLLECTOR_SQL.journalRows,
    AGENT_SCHEMA9_COLLECTOR_SQL.replyAttemptCounts,
  ]);
  assert.ok(world.calls.includes('ecs/describe-services'));
  assert.ok(world.calls.includes('ecs/list-tasks'));
  // The collector requires a query channel; a caller-supplied drain payload is
  // not an input and cannot replace the actual reads.
  await assert.rejects(collectAgentSchema9CutoverEvidence({
    io: world.io, asset, expectedDeployed: a2ExpectedOld(), drain: a2Drain(), now: a2Clock(),
  }), /requires a read-only Agent database query channel/);
});

test('the collector refuses a mismatched 8/8 prefix, nonzero reply attempts, wrong deployed identity, non-quiescent services and query failures', async () => {
  const asset = agentSchema9Asset();
  const collect = (overrides = {}) => collectAgentSchema9CutoverEvidence({
    io: a2CollectorWorld().io, asset, expectedDeployed: a2ExpectedOld(),
    query: a2CollectorDatabase(asset).query, now: a2Clock(), ...overrides,
  });
  const seven = a2CollectorDatabase(asset, { applied: 7 });
  await assert.rejects(collect({ query: seven.query }), /requires the pre-cutover schema 8 applied record/);
  const nine = a2CollectorDatabase(asset, { applied: 9 });
  await assert.rejects(collect({ query: nine.query }), /requires the pre-cutover schema 8 applied record/);
  const wrongRow = a2CollectorDatabase(asset);
  wrongRow.state.rows[3].hash = 'e'.repeat(64);
  await assert.rejects(collect({ query: wrongRow.query }), /requires the pre-cutover schema 8 applied record/);
  const pending = a2CollectorDatabase(asset, { pending: 1 });
  await assert.rejects(collect({ query: pending.query }),
    /requires no active\/pending reply attempts owned by an old schema-8 binary: pending 1, running 0/);
  const running = a2CollectorDatabase(asset, { running: 1 });
  await assert.rejects(collect({ query: running.query }),
    /requires no active\/pending reply attempts owned by an old schema-8 binary: pending 0, running 1/);
  await assert.rejects(collect({ expectedDeployed: { ...a2ExpectedOld(), agentCommit: 'e'.repeat(40) } }),
    /does not match the expected old schema-8 artifact/);
  const noParams = a2CollectorWorld();
  noParams.world.stacks['AnyWearAgentRuntimeStack-beta'].Parameters = [];
  await assert.rejects(collect({ io: noParams.io }), /Invalid deployed Agent AgentCommitSha/);

  const busy = a2CollectorWorld();
  busy.world.services['beta-anywear-agent'].desiredCount = 1;
  let queried = 0;
  await assert.rejects(collect({ io: busy.io, query: async () => { queried += 1; return []; } }),
    /Quiescence requires beta-anywear-agent scaled to zero/);
  assert.equal(queried, 0, 'the collector never reads database evidence before quiescence is proven');
  const tasks = a2CollectorWorld();
  tasks.world.runningTasks = ['arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/abcdef'];
  await assert.rejects(collect({ io: tasks.io }), /no RUNNING task.*observed 1/);

  const failing = a2CollectorDatabase(asset);
  const failQuery = async (sql) => sql === AGENT_SCHEMA9_COLLECTOR_SQL.journalRows
    ? Promise.reject(new Error('database unreachable')) : failing.query(sql);
  await assert.rejects(collect({ query: failQuery }), /database unreachable/);
  await assert.rejects(collect({ query: async (sql) => sql === AGENT_SCHEMA9_COLLECTOR_SQL.journalRelation ? [] : [] }),
    /journal relation probe must return exactly one boolean present row/);
});

test('the collector refuses evidence captured before the quiescence observation or after the hold ended', async () => {
  const asset = agentSchema9Asset();
  const world = a2CollectorWorld();
  const db = a2CollectorDatabase(asset);
  let call = 0;
  await assert.rejects(collectAgentSchema9CutoverEvidence({
    io: world.io, asset, expectedDeployed: a2ExpectedOld(), query: db.query,
    now: () => [1000, 500, 2000][call++],
  }), /database evidence was captured before the quiescence observation/);
  call = 0;
  await assert.rejects(collectAgentSchema9CutoverEvidence({
    io: world.io, asset, expectedDeployed: a2ExpectedOld(), query: db.query,
    now: () => [1000, 2000, 1500][call++],
  }), /quiescence hold ended before the evidence was captured/);
});

test('the authorized A2 cutover candidate collects trusted evidence inside the gated operation and launches agent-migrate exactly once', async () => {
  const asset = agentSchema9Asset();
  const world = a2CollectorWorld();
  const db = a2CollectorDatabase(asset);
  const launches = [];
  const result = await runAgentSchema9CutoverCandidate({
    io: world.io, env: a2CutoverEnv(), release: a2Release, asset,
    expectedDeployed: a2ExpectedOld(), query: db.query, now: a2Clock(),
    launch: async (io, revision) => {
      launches.push(revision);
      db.state.rows = a2RawJournalRows(asset, 9);
      return { task: 'stopped' };
    },
  });
  assert.deepEqual(launches, [{ digest: a2Release.imageDigest, commit: a2Release.agentCommit }]);
  assert.equal(launches.length, 1);
  assert.equal(result.evidence.applied.applied_schema_version, 8);
  assert.equal(result.evidence.drain.pending_reply_attempts, 0);
  assert.equal(result.evidence.drain.running_reply_attempts, 0);
  assert.equal(result.post_state.applied_schema_version, 9);
  assert.deepEqual(result.schema, { from: 8, to: 9 });
  assert.equal(result.operation, 'cutover-agent-schema9');

  // Authorization env flags alone are not proof: without the trusted collector
  // data source the operation refuses before any launch, even if a caller passes
  // a drain-looking object.
  let launchCount = 0;
  await assert.rejects(runAgentSchema9CutoverCandidate({
    io: world.io, env: a2CutoverEnv(), release: a2Release, asset,
    expectedDeployed: a2ExpectedOld(), drain: a2Drain(),
    launch: async () => { launchCount += 1; },
  }), /requires the Infra-owned trusted read-only Agent database collector/);
  assert.equal(launchCount, 0);

  let queried = 0;
  await assert.rejects(runAgentSchema9CutoverCandidate({
    io: world.io, env: a2CutoverEnv({ AGENT_SCHEMA9_CUTOVER_AUTHORIZED: '' }), release: a2Release, asset,
    expectedDeployed: a2ExpectedOld(), query: async () => { queried += 1; return []; },
    launch: async () => { launchCount += 1; },
  }), /requires AGENT_SCHEMA9_CUTOVER_AUTHORIZED=true/);
  assert.equal(queried, 0);
  assert.equal(launchCount, 0);

  // A collector query failure refuses before any launch.
  const failDb = a2CollectorDatabase(asset);
  const badQuery = async (sql) => {
    if (sql === AGENT_SCHEMA9_COLLECTOR_SQL.journalRows) throw new Error('db query failed');
    return failDb.query(sql);
  };
  await assert.rejects(runAgentSchema9CutoverCandidate({
    io: a2CollectorWorld().io, env: a2CutoverEnv(), release: a2Release, asset,
    expectedDeployed: a2ExpectedOld(), query: badQuery, now: a2Clock(),
    launch: async () => { launchCount += 1; },
  }), /db query failed/);
  assert.equal(launchCount, 0);

  // Post-state still schema 8 refuses after the one-shot.
  const stuck = a2CollectorDatabase(asset);
  let stuckLaunches = 0;
  await assert.rejects(runAgentSchema9CutoverCandidate({
    io: a2CollectorWorld().io, env: a2CutoverEnv(), release: a2Release, asset,
    expectedDeployed: a2ExpectedOld(), query: stuck.query, now: a2Clock(),
    launch: async () => { stuckLaunches += 1; },
  }), /post-state must be applied schema 9 with 9 applied rows and local_journal_length 9/);
  assert.equal(stuckLaunches, 1);

  // The same gated operation holds admission closed through the migration
  // window: a service returning after launch refuses the run.
  const busyAfter = a2CollectorWorld();
  const busyDb = a2CollectorDatabase(asset);
  await assert.rejects(runAgentSchema9CutoverCandidate({
    io: busyAfter.io, env: a2CutoverEnv(), release: a2Release, asset,
    expectedDeployed: a2ExpectedOld(), query: busyDb.query, now: a2Clock(),
    launch: async () => {
      busyDb.state.rows = a2RawJournalRows(asset, 9);
      busyAfter.world.services['beta-anywear-agent'].runningCount = 1;
    },
  }), /Quiescence requires beta-anywear-agent scaled to zero/);
});

test('the Infra RDS Data API adapter issues ExecuteStatement with the resolved ARNs and never returns secret values', async () => {
  const host = 'beta-agent.cluster.example';
  const secretArn = 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_database-AbCdEf';
  const clusterArn = 'arn:aws:rds:ap-east-1:650880818323:cluster:beta-anywear';
  const calls = [];
  const io = { async aws(args) {
    calls.push(args);
    if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
      return { Stacks: [{ StackName: 'AnyWearPlatformStack-beta', StackStatus: 'UPDATE_COMPLETE',
        Outputs: [
          { OutputKey: 'EcsClusterName', OutputValue: 'beta-anywear' },
          { OutputKey: 'DatabaseHost', OutputValue: host },
          { OutputKey: 'AgentDatabaseSecretArn', OutputValue: secretArn },
        ] }] };
    }
    if (args[0] === 'rds' && args[1] === 'describe-db-clusters') {
      return { DBClusters: [{ Endpoint: host, DBClusterArn: clusterArn, DBClusterIdentifier: 'beta-anywear' }] };
    }
    if (args[0] === 'secretsmanager' && args[1] === 'get-secret-value') {
      return { SecretString: JSON.stringify({ dbname: 'anywear_agent', username: 'anywear_agent',
        password: 'super-secret-password' }) };
    }
    if (args[0] === 'rds-data' && args[1] === 'execute-statement') {
      return { formattedRecords: JSON.stringify([{ pending: 0, running: 0 }]) };
    }
    throw new Error(`unexpected AWS call ${args.slice(0, 2).join(' ')}`);
  } };
  const query = await createAgentSchema9RdsDataQuery(io);
  const rows = await query(AGENT_SCHEMA9_COLLECTOR_SQL.replyAttemptCounts);
  assert.deepEqual(rows, [{ pending: 0, running: 0 }]);
  const execute = calls.find((args) => args[0] === 'rds-data');
  assert.ok(execute.includes(clusterArn));
  assert.ok(execute.includes(secretArn));
  assert.ok(execute.includes('anywear_agent'));
  assert.ok(execute.includes(AGENT_SCHEMA9_COLLECTOR_SQL.replyAttemptCounts));
  assert.equal(JSON.stringify(rows).includes('super-secret-password'), false);
  const unreadable = { async aws(args) {
    if (args[0] === 'rds-data') return {};
    return io.aws(args);
  } };
  const bad = await createAgentSchema9RdsDataQuery(unreadable);
  await assert.rejects(bad(AGENT_SCHEMA9_COLLECTOR_SQL.replyAttemptCounts),
    /returned no readable formattedRecords/);
});
