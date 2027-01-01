import { canonicalJson, exact, matches, integer, parseJson, sha256, HASH, SHA, DIGEST } from './json-contract.mjs';
import { describeStack, terminalStackStatuses, runtimeStack } from './one-writer.mjs';
import { validateAppliedSchemaRecord } from './schema-gate.mjs';
import { validateAgentSchemaAsset, validateSchemaAsset } from './schema-asset.mjs';
import {
  AGENT_CHECKPOINTER_MIGRATION_ROWS, AGENT_CHECKPOINTER_READINESS_ROUTES,
  AGENT_CHECKPOINTER_ROLE_SEPARATION_WAIVER,
  AGENT_CHECKPOINTER_SETUP_ENTRYPOINT, AGENT_CHECKPOINTER_TABLES,
  validateAgentCheckpointerDeclaration,
} from './agent-checkpointer-declaration.mjs';

// Issue #559 (checkpoint memory) — Infra-side CANDIDATE contracts and gates.
//
// Nothing in this module is wired into `mutate.yml`, `runtime-operation.mjs`,
// `operation-boundaries.mjs` or the `verify-operation` job. The two candidate
// operations below have NO dispatch path: they exist as reviewed definitions and
// as dependency-injected gate functions the tests exercise with mocked AWS/GitHub
// boundaries. A later, separately authorized change must register a manual
// dispatch (explicit authorization input) before either can run against AWS.
//
// The approved design is ADR-0059 and its companion contract (merged Meta PR #423).
// The checkpoint schema is owned by the official `PostgresSaver@1.2.0`; Infra never
// copies or runs its DDL. The only writer is the Agent's existing `agent-migrate`
// one-shot, which holds the PostgreSQL advisory lock around official setup() and
// its verification. Runtime replicas never call setup(). Infra's candidate operation
// invokes that SAME `agent-migrate` vector; it defines no parallel setup command.

// ---------------------------------------------------------------------------
// Candidate tuple (28 / 28 / 27). A declaration only: nothing here publishes,
// deploys, qualifies or accepts a release.
// ---------------------------------------------------------------------------
export const CHECKPOINT_MEMORY_TUPLE = Object.freeze({
  issue: 'anywear-ai/AnyWear#559',
  stage: 'beta',
  state: 'candidate-not-published-not-accepted',
  client: Object.freeze({ compiled_version: 28 }),
  agent: Object.freeze({
    chat_floor: 28,
    chat_protocol: 'durable-checkpoint-v1',
    schema_version: 9,
  }),
  service: Object.freeze({
    global_compiled_floor: 27,
    recovered_schema_version: 34,
    recovered_journal_length: 41,
  }),
  capabilities: Object.freeze({
    chat_protocol: 'durable-checkpoint-v1',
    durable_checkpoint: Object.freeze({ version: 1, min_client_version: 28 }),
    checkpoint_memory: Object.freeze({ version: 1, min_client_version: 28 }),
  }),
  quarantined: Object.freeze({
    client_compiled_versions: Object.freeze([26]),
    agent_schema_versions: Object.freeze([7, 8]),
    service_schema_versions: Object.freeze([35]),
  }),
});

const refuse = (message) => { throw new Error(message); };

/** Client compiled 28. Old compiled 26 is refused; 27 is not a reviewed candidate. */
export function assertClientCompiledVersion(version) {
  integer(version, 'Client compiled version', 0);
  if (version < CHECKPOINT_MEMORY_TUPLE.client.compiled_version) {
    refuse(`Client compiled version ${version} is refused: the checkpoint-memory candidate requires 28; old v26 artifacts are quarantined`);
  }
  return version;
}

/** The Agent chat floor is max(sealed, live, 28); a floor below 28 refuses. */
export function assertAgentChatFloor(floor) {
  integer(floor, 'Agent chat floor', 0);
  if (floor < CHECKPOINT_MEMORY_TUPLE.agent.chat_floor) {
    refuse(`Agent chat floor ${floor} is refused: the checkpoint-memory candidate requires 28; old v7 callers are refused`);
  }
  return floor;
}

/** The Service global compiled floor is 27; the old 26 floor is refused. */
export function assertServiceGlobalFloor(floor) {
  integer(floor, 'Service global compiled floor', 0);
  if (floor < CHECKPOINT_MEMORY_TUPLE.service.global_compiled_floor) {
    refuse(`Service global compiled floor ${floor} is refused: the checkpoint-memory candidate requires 27; old Client 26 / Agent v7 callers are refused`);
  }
  return floor;
}

/** Only Agent schema v9 is admitted; the old schema 8 and v7 are quarantined. */
export function assertAgentSchemaVersion(version) {
  integer(version, 'Agent schema version', 0);
  if (version !== CHECKPOINT_MEMORY_TUPLE.agent.schema_version) {
    refuse(`Agent schema version ${version} is refused: the A2 checkpoint-memory tuple requires schema 9 (old schema 8 and v7 are quarantined)`);
  }
  return version;
}

/**
 * Only the recovered Service schema is compliant: schema 34 / journal 41.
 * Leaving schema 35 / journal 42 in place (Recovery-B) is the opposite of
 * compliant and is never reported as such.
 */
export function assertServiceRecoveredSchema(schemaVersion, journalLength) {
  integer(schemaVersion, 'Service applied schema version', 0);
  integer(journalLength, 'Service applied journal length', 0);
  if (schemaVersion === 35 || journalLength === 42) {
    refuse(`Service schema ${schemaVersion}/journal ${journalLength} is the partial #554 state and is NOT compliant; Recovery-A requires schema 34/journal 41`);
  }
  if (schemaVersion !== CHECKPOINT_MEMORY_TUPLE.service.recovered_schema_version
    || journalLength !== CHECKPOINT_MEMORY_TUPLE.service.recovered_journal_length) {
    refuse(`Service schema ${schemaVersion}/journal ${journalLength} is not the recovered schema 34/journal 41`);
  }
  return { schema_version: schemaVersion, journal_length: journalLength };
}

/**
 * Validate the checkpoint-memory capability declarations from `GET /chat/capabilities`.
 * Required members are compared exactly; unrelated capabilities are allowed to
 * exist beside them (the same response advertises image/conversation capabilities).
 */
export function assertCheckpointMemoryCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new Error('Invalid checkpoint-memory capabilities response');
  }
  if (capabilities.chat_protocol !== CHECKPOINT_MEMORY_TUPLE.agent.chat_protocol) {
    refuse(`chat_protocol ${String(capabilities.chat_protocol)} is not durable-checkpoint-v1`);
  }
  for (const [name, expected] of Object.entries({
    durable_checkpoint: CHECKPOINT_MEMORY_TUPLE.capabilities.durable_checkpoint,
    checkpoint_memory: CHECKPOINT_MEMORY_TUPLE.capabilities.checkpoint_memory,
  })) {
    exact(capabilities[name], ['version', 'min_client_version'], `${name} capability`);
    if (capabilities[name].version !== expected.version
      || capabilities[name].min_client_version !== expected.min_client_version) {
      refuse(`${name} must be version ${expected.version} at min_client_version ${expected.min_client_version}`);
    }
  }
  integer(capabilities.min_client_version, 'checkpoint-memory capabilities min_client_version', 0);
  if (capabilities.min_client_version < 28) refuse('capabilities min_client_version is below 28');
  return capabilities;
}

/**
 * `/chat/health.minimum_client_version` is the Service global floor (the sealed
 * `service_contract.client_version`), NOT the Agent chat floor. The approved
 * contract keeps that field's existing meaning; the Agent chat floor 28 lives in
 * `/chat/capabilities` and in the sealed Agent source replayed below. The deploy
 * gate therefore requires the Service global floor >= 27 (refusing old 26), the
 * #559 chat protocol and A2 Agent schema 9, and that the health floor equals the
 * sealed Service contract floor it carries.
 */
export function assertAgentChatHealth(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid agent chat health response');
  if (body.status !== 'ok') refuse(`agent chat health status is ${String(body.status)}`);
  if (!body.service_contract || typeof body.service_contract !== 'object' || Array.isArray(body.service_contract)) {
    throw new Error('Invalid /chat/health service_contract');
  }
  integer(body.service_contract.client_version, '/chat/health service_contract.client_version', 0);
  assertServiceGlobalFloor(body.minimum_client_version);
  if (body.minimum_client_version !== body.service_contract.client_version) {
    refuse(`/chat/health minimum_client_version ${body.minimum_client_version} is not the sealed service_contract.client_version ${body.service_contract.client_version}; health reports the Service global floor, not the Agent chat floor 28 (see /chat/capabilities)`);
  }
  if (body.chat_protocol !== CHECKPOINT_MEMORY_TUPLE.agent.chat_protocol) {
    refuse(`/chat/health chat_protocol ${String(body.chat_protocol)} is not durable-checkpoint-v1`);
  }
  assertAgentSchemaVersion(body.schema_version);
  return body;
}

export const AGENT_CHAT_TYPES_PATH = 'src/chat/types.ts';
const AGENT_CHAT_PROTOCOL_LINE = "export const CHAT_PROTOCOL = 'durable-checkpoint-v1' as const;";
const AGENT_CHAT_DURABLE_CAPABILITY_LINE = 'export const DURABLE_CHECKPOINT_CAPABILITY = Object.freeze({ version: 1, min_client_version: CHAT_MIN_CLIENT_VERSION });';
const AGENT_CHAT_CHECKPOINT_CAPABILITY_LINE = 'export const CHECKPOINT_MEMORY_CAPABILITY = Object.freeze({ version: 1, min_client_version: CHAT_MIN_CLIENT_VERSION });';
const AGENT_CHAT_FLOOR_LINE = /^export const CHAT_MIN_CLIENT_VERSION = (0|[1-9][0-9]*) as const;$/;

/**
 * Replay the Agent-owned compiled chat floor from the actual source the sealed
 * image was built from (`src/chat/types.ts` at the immutable agent commit). This
 * is the chat-floor source; `/chat/health.minimum_client_version` is only the
 * Service global floor. A missing/shifted declaration, a chat floor below 28,
 * a wrong protocol, or capability declarations that do not use the floor refuse.
 */
export function assertAgentChatContractSource(source) {
  if (typeof source !== 'string' || source.length === 0 || source.length > 1024 * 1024) {
    throw new Error('The Agent src/chat/types.ts source is missing or unreadable');
  }
  const lines = source.split(/\r?\n/);
  const count = (line) => lines.filter((entry) => entry === line).length;
  for (const [label, line] of [
    ['CHAT_PROTOCOL', AGENT_CHAT_PROTOCOL_LINE],
    ['DURABLE_CHECKPOINT_CAPABILITY', AGENT_CHAT_DURABLE_CAPABILITY_LINE],
    ['CHECKPOINT_MEMORY_CAPABILITY', AGENT_CHAT_CHECKPOINT_CAPABILITY_LINE],
  ]) {
    const observed = count(line);
    if (observed !== 1) {
      throw new Error(`The Agent src/chat/types.ts must carry exactly one anchored ${label} declaration; found ${observed}`);
    }
  }
  const floorLines = lines.filter((line) => AGENT_CHAT_FLOOR_LINE.test(line));
  if (floorLines.length !== 1) {
    throw new Error(`The Agent src/chat/types.ts must carry exactly one anchored CHAT_MIN_CLIENT_VERSION declaration; found ${floorLines.length}`);
  }
  const floor = Number(AGENT_CHAT_FLOOR_LINE.exec(floorLines[0])[1]);
  assertAgentChatFloor(floor);
  const capabilities = {
    chat_protocol: CHECKPOINT_MEMORY_TUPLE.agent.chat_protocol,
    min_client_version: floor,
    durable_checkpoint: { version: 1, min_client_version: floor },
    checkpoint_memory: { version: 1, min_client_version: floor },
  };
  assertCheckpointMemoryCapabilities(capabilities);
  return { chat_protocol: capabilities.chat_protocol, chat_min_client_version: floor, capabilities };
}

// ---------------------------------------------------------------------------
// The saver declaration and the approved Beta role-separation deviation.
// ---------------------------------------------------------------------------

/**
 * User decision (Option A, Beta deviation): the single existing `anywear_agent`
 * database-owner login/secret is shared by the runtime and migrate task families.
 * No second DML-only PostgreSQL runtime role is built. The approved split is the
 * distinct ECS task roles plus the code paths: runtime `ddl:false` /
 * `calls_setup:false`, migrate one-shot `ddl:true` / `calls_setup:true`.
 *
 * This is an explicit APPROVED Beta limitation. Runtime is NOT DML-only at the
 * PostgreSQL grant layer and no such claim is made; the contract validation item
 * "runtime role DML-only tests" is waived. The waiver is defined beside the exact
 * roles in `agent-checkpointer-declaration.mjs`, whose shared sealed-artifact
 * validator enforces it on every accepting path.
 */
export const CHECKPOINT_ROLE_SEPARATION_WAIVER = AGENT_CHECKPOINTER_ROLE_SEPARATION_WAIVER;

/**
 * Assert the approved honest role declaration and record the waiver. The shared
 * sealed-artifact validator already requires the exact shipped `roles` object
 * (the shared `anywear_agent` login, runtime `ddl:false`/`calls_setup:false`,
 * migrate `ddl:true`/`calls_setup:true`, exact privilege wording and notes); a
 * false DB-grant DML-only claim or any alternate login refuses there first.
 */
export function assertCheckpointDatabaseRoleSeparation(checkpointer) {
  validateAgentCheckpointerDeclaration(checkpointer);
  const { runtime, migrate } = checkpointer.roles;
  return {
    ...CHECKPOINT_ROLE_SEPARATION_WAIVER,
    runtime_login: runtime.login,
    migrate_login: migrate.login,
    shared_login: true,
    runtime: { ddl: runtime.ddl, calls_setup: runtime.calls_setup },
    migrate: { ddl: migrate.ddl, calls_setup: migrate.calls_setup },
  };
}

/** Validate the `checkpointer` member required on the sealed `agent-schema.json`. */
export function validateCheckpointMemoryDeclaration(checkpointer) {
  return validateAgentCheckpointerDeclaration(checkpointer);
}

/** The evidence recorded by the setup candidate after the one-shot returns 0. */
export function assertCheckpointSetupDeclaration(declaration) {
  validateAgentCheckpointerDeclaration(declaration);
  if (canonicalJson(declaration.setup_entrypoint) !== canonicalJson([...AGENT_CHECKPOINTER_SETUP_ENTRYPOINT])) {
    refuse(`checkpoint setup entrypoint ${JSON.stringify(declaration.setup_entrypoint)} is not ${JSON.stringify([...AGENT_CHECKPOINTER_SETUP_ENTRYPOINT])}`);
  }
  assertCheckpointDatabaseRoleSeparation(declaration);
  return declaration;
}

// ---------------------------------------------------------------------------
// Candidate one-shot definitions.
//
// Both are definitions only. Neither name is in `workflowOperations`, no
// `workflow_dispatch` option names it, and no `runtime-operation` branch reaches
// it: there is no automatically executable path and no dispatch exists until a
// later reviewed change adds one.
// ---------------------------------------------------------------------------
export const CHECKPOINT_SETUP_CANDIDATE = Object.freeze({
  operation: 'setup-agent-checkpoints',
  family: 'agent-migrate',
  entrypoint: AGENT_CHECKPOINTER_SETUP_ENTRYPOINT,
  automatic: false,
  dispatch: null,
  authorization_environment: 'CHECKPOINT_SETUP_AUTHORIZED',
  maintenance_environment: 'CHECKPOINT_SETUP_MAINTENANCE_WINDOW_ID',
});

export const RECOVERY_A_CANDIDATE = Object.freeze({
  operation: 'recover-service-0041',
  family: 'migrate',
  automatic: false,
  dispatch: null,
  // Fixed by AnyWear-Service PR #218 (head 359d28039bf8a730098be1490329a3de9378c350):
  // the Service-owned CLI, no argv. It reads the two confirmation variables as
  // environment and acquires the existing Service migration advisory lock itself.
  service_command: Object.freeze(['node', 'dist/reverse-0041.js']),
  migration_lock_key: 2031001,
  authorization_environment: 'RECOVERY_A_AUTHORIZED',
  maintenance_environment: 'RECOVERY_A_MAINTENANCE_WINDOW_ID',
  snapshot_environment: 'RECOVERY_A_SNAPSHOT_IDENTIFIER',
});

const MAINTENANCE_WINDOW_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SNAPSHOT_IDENTIFIER = /^[A-Za-z][A-Za-z0-9-]{0,254}$/;

/** The explicit authorization flag + maintenance state required by the setup candidate. */
export function checkpointSetupAuthorization(env = process.env) {
  if (env.INFRA_OPERATION !== CHECKPOINT_SETUP_CANDIDATE.operation) {
    refuse(`checkpoint setup runs only as the separate ${CHECKPOINT_SETUP_CANDIDATE.operation} candidate operation, not ${String(env.INFRA_OPERATION ?? 'unstated')}; ordinary deploy-agent/migrate never invoke it`);
  }
  if (env.CHECKPOINT_SETUP_AUTHORIZED !== 'true') {
    refuse('checkpoint setup requires CHECKPOINT_SETUP_AUTHORIZED=true: an explicit operator/user authorization after exact review; without it nothing is launched');
  }
  const window = env.CHECKPOINT_SETUP_MAINTENANCE_WINDOW_ID ?? '';
  if (!MAINTENANCE_WINDOW_ID.test(window)) {
    refuse('checkpoint setup requires CHECKPOINT_SETUP_MAINTENANCE_WINDOW_ID (the recorded maintenance window)');
  }
  return Object.freeze({ operation: CHECKPOINT_SETUP_CANDIDATE.operation, maintenance_window_id: window });
}

/** The explicit authorization flag + maintenance window + snapshot required by Recovery-A. */
export function recoveryAAuthorization(env = process.env) {
  if (env.INFRA_OPERATION !== RECOVERY_A_CANDIDATE.operation) {
    refuse(`Recovery-A runs only as the separate ${RECOVERY_A_CANDIDATE.operation} candidate operation, not ${String(env.INFRA_OPERATION ?? 'unstated')}; ordinary deploy/migrate never invoke it`);
  }
  if (env.RECOVERY_A_AUTHORIZED !== 'true') {
    refuse('Recovery-A requires RECOVERY_A_AUTHORIZED=true: an explicit operator/user authorization after exact review; without it nothing is launched');
  }
  // Service PR #218 reads both confirmation variables with `.trim()` and requires
  // both non-empty; the Infra gate mirrors that exactly.
  const window = String(env.RECOVERY_A_MAINTENANCE_WINDOW_ID ?? '').trim();
  if (!window) {
    refuse('Recovery-A requires RECOVERY_A_MAINTENANCE_WINDOW_ID: the approved maintenance window (non-empty)');
  }
  const snapshot = String(env.RECOVERY_A_SNAPSHOT_IDENTIFIER ?? '').trim();
  if (!snapshot) {
    refuse('Recovery-A requires RECOVERY_A_SNAPSHOT_IDENTIFIER: the recorded Aurora cluster snapshot taken in the schema-35 state (non-empty)');
  }
  return Object.freeze({
    operation: RECOVERY_A_CANDIDATE.operation,
    maintenance_window_id: window,
    snapshot_identifier: snapshot,
  });
}

// ---------------------------------------------------------------------------
// Maintenance / quiescence: no old writers, no competing migration or setup.
// All reads are dependency-injected through `io.aws`; nothing here mutates.
// ---------------------------------------------------------------------------
const PLATFORM_STACK = 'AnyWearPlatformStack-beta';
const EGRESS_STACK = 'AnyWearEgressStack-beta';
const AGENT_STACK = 'AnyWearAgentRuntimeStack-beta';
const RUNTIME_SERVICES = Object.freeze(['beta-anywear-api', 'beta-anywear-worker']);
const AGENT_SERVICES = Object.freeze(['beta-anywear-agent']);

function outputValue(stack, key) {
  return (stack?.Outputs ?? []).find((output) => output?.OutputKey === key)?.OutputValue;
}

async function assertServicesScaledToZero(io, cluster, names, label) {
  const response = await io.aws(['ecs', 'describe-services', '--cluster', cluster, '--services', ...names]);
  if (!Array.isArray(response?.services)) throw new Error(`The ${label} ECS services could not be read`);
  for (const name of names) {
    const service = response.services.find((candidate) => candidate?.serviceName === name);
    if (!service) throw new Error(`${label} service ${name} is not listed; quiescence cannot be proven`);
    const counts = ['desiredCount', 'runningCount', 'pendingCount'].map((field) => service[field]);
    if (counts.some((value) => !Number.isSafeInteger(value) || value !== 0)) {
      throw new Error(`Quiescence requires ${name} scaled to zero (desired/running/pending = 0/0/0); observed ${counts.join('/')}`);
    }
  }
}

/**
 * Prove the maintenance state for a checkpoint-memory one-shot: the persistent
 * Platform/Egress stacks are terminal, the Runtime and Agent stacks (when present)
 * are terminal with their services scaled to exactly zero, and no task is RUNNING.
 * A missing Runtime or Agent stack is the stopped state and is allowed.
 */
export async function assertCheckpointMaintenanceQuiescence(io) {
  const platform = await describeStack(io, PLATFORM_STACK);
  if (platform?.StackName !== PLATFORM_STACK || !terminalStackStatuses.has(platform.StackStatus)) {
    throw new Error(`checkpoint maintenance requires a terminal ${PLATFORM_STACK}; observed ${platform?.StackStatus ?? 'unavailable'}`);
  }
  const egress = await describeStack(io, EGRESS_STACK);
  if (egress?.StackName !== EGRESS_STACK || !terminalStackStatuses.has(egress.StackStatus)) {
    throw new Error(`checkpoint maintenance requires a terminal ${EGRESS_STACK} (the one-shot's network); observed ${egress?.StackStatus ?? 'absent'}`);
  }
  const cluster = outputValue(platform, 'EcsClusterName');
  if (typeof cluster !== 'string' || cluster.length === 0) {
    throw new Error(`checkpoint maintenance requires the ${PLATFORM_STACK} EcsClusterName output`);
  }
  const runtime = await describeStack(io, runtimeStack);
  if (runtime !== undefined) {
    if (runtime.StackName !== runtimeStack || !terminalStackStatuses.has(runtime.StackStatus)) {
      throw new Error(`checkpoint maintenance requires a terminal ${runtimeStack}; observed ${runtime?.StackStatus ?? 'unavailable'}`);
    }
    await assertServicesScaledToZero(io, cluster, RUNTIME_SERVICES, 'Runtime');
  }
  const agent = await describeStack(io, AGENT_STACK);
  if (agent !== undefined) {
    if (agent.StackName !== AGENT_STACK || !terminalStackStatuses.has(agent.StackStatus)) {
      throw new Error(`checkpoint maintenance requires a terminal ${AGENT_STACK}; observed ${agent?.StackStatus ?? 'unavailable'}`);
    }
    await assertServicesScaledToZero(io, cluster, AGENT_SERVICES, 'Agent');
  }
  const listed = await io.aws(['ecs', 'list-tasks', '--cluster', cluster, '--desired-status', 'RUNNING']);
  if (!Array.isArray(listed?.taskArns)) throw new Error(`checkpoint maintenance could not list RUNNING tasks in ${cluster}`);
  if (listed.taskArns.length !== 0) {
    throw new Error(`checkpoint maintenance requires no RUNNING task in ${cluster}; observed ${listed.taskArns.length} (a competing migration/setup/verifier may be in flight)`);
  }
  return {
    cluster,
    runtime_present: runtime !== undefined,
    agent_present: agent !== undefined,
    running_tasks: 0,
    services: { runtime: RUNTIME_SERVICES.length, agent: AGENT_SERVICES.length, scaled_to_zero: true },
  };
}

export const assertCheckpointSetupQuiescence = assertCheckpointMaintenanceQuiescence;
export const assertRecoveryAQuiescence = assertCheckpointMaintenanceQuiescence;

function checkpointRevision(release) {
  exact(release, ['releaseTag', 'agentCommit', 'imageDigest'], 'checkpoint setup agent release');
  matches(release.releaseTag, /^agent-artifacts-[a-f0-9]{40}$/, 'checkpoint setup agent artifact tag');
  matches(release.agentCommit, SHA, 'checkpoint setup agent commit');
  return { digest: matches(release.imageDigest, DIGEST, 'checkpoint setup agent image digest'), commit: release.agentCommit };
}

/**
 * The candidate setup operation. NOT reachable from deploy-agent/migrate: it
 * requires the separate operation name, the explicit authorization flag, the
 * maintenance window, a valid Agent declaration (including the approved Option-A
 * Beta role waiver), proven quiescence, then launches the existing
 * `agent-migrate` one-shot once.
 *
 * `probeReadiness` is the injected read-only Agent checkpoint probe (pre and post).
 * Its response is not implemented by this candidate: the caller must supply the
 * reviewed read-only probe; a missing probe fails closed before any launch.
 */
export async function runCheckpointSetupCandidate({
  io, env, release, declaration,
  probeReadiness, assertQuiescence = assertCheckpointSetupQuiescence,
  launch = async (targetIo, revision) => targetIo.oneShot('agent-migrate', revision),
} = {}) {
  const authorization = checkpointSetupAuthorization(env);
  const revision = checkpointRevision(release);
  validateAgentCheckpointerDeclaration(declaration);
  assertCheckpointSetupDeclaration(declaration);
  if (typeof probeReadiness !== 'function') {
    throw new Error('checkpoint setup requires the Agent-declared read-only readiness probe (pre and post); refusing with nothing launched');
  }
  const quiescence = await assertQuiescence(io);
  const before = await probeReadiness({ io, revision, declaration, phase: 'before' });
  if (!before || typeof before !== 'object') throw new Error('the pre-setup checkpoint readiness probe returned no observation');
  const launched = await launch(io, revision);
  const after = await probeReadiness({ io, revision, declaration, phase: 'after' });
  if (!after || after.result !== 'ready') {
    throw new Error(`the post-setup checkpoint readiness probe is not ready (observed ${JSON.stringify(after?.result ?? after)}); the one-shot returned 0 but the checkpoint schema is not verified`);
  }
  return { operation: CHECKPOINT_SETUP_CANDIDATE.operation, maintenance_window_id: authorization.maintenance_window_id,
    revision, quiescence, before, after, one_shot: launched ?? null };
}

// ---------------------------------------------------------------------------
// Recovery-A (reverse 0041) candidate.
//
// Service PR #218 (head 359d28039bf8a730098be1490329a3de9378c350) fixes the
// interface this candidate consumes: the Service-owned `node dist/reverse-0041.js`
// one-shot, environment RECOVERY_A_SNAPSHOT_IDENTIFIER and
// RECOVERY_A_MAINTENANCE_WINDOW_ID, stdout containing only canonical JSON lines —
// one `reverse_0041_evidence` line when the read gates passed (before any DDL)
// and exactly one result line `reverse_0041_completed` | `reverse_0041_refused` |
// `reverse_0041_indeterminate`; exit 0 completed, 2 refused, 3 indeterminate.
// Service owns the transaction and its existing migration advisory lock (2031001);
// Infra never sends SQL. Gates that refuse before the evidence line (action rows,
// links, legacy residue, catalog mismatch, confirmation) emit only the result line.
// ---------------------------------------------------------------------------
export const RECOVERY_A_RETIRED_MIGRATION = Object.freeze({
  tag: '0041_service_actions',
  hash: 'bdc11b106d3bf3b09e0ecce32d4c4f3d984a30c7eadcc31a1789f8a75cb48765',
  created_at: 1798250761347,
});
export const RECOVERY_A_BASELINE_TAIL = '0040_weather_snapshot_cache_leases';
export const RECOVERY_A_EVIDENCE_RESULT = 'reverse_0041_evidence';
export const RECOVERY_A_COMPLETED_RESULT = 'reverse_0041_completed';
export const RECOVERY_A_REFUSED_RESULT = 'reverse_0041_refused';
export const RECOVERY_A_INDETERMINATE_RESULT = 'reverse_0041_indeterminate';
export const RECOVERY_A_OK = 'REVERSE_0041_OK';
export const RECOVERY_A_EXIT = Object.freeze({ completed: 0, refused: 2, indeterminate: 3 });
export const RECOVERY_A_CATALOG_EXPECTATION = Object.freeze({
  table: 'service_actions', columns: 31, constraints: 8, indexes: 10,
});

export function assertRecoveryACandidateAsset(asset) {
  validateSchemaAsset(asset);
  const target = CHECKPOINT_MEMORY_TUPLE.service;
  if (asset.current_version !== target.recovered_schema_version
    || asset.minimum_version !== target.recovered_schema_version
    || asset.minimum_migration_count !== target.recovered_journal_length
    || asset.migrations.length !== target.recovered_journal_length) {
    refuse(`Recovery-A requires the sealed schema-34/journal-41 Service candidate; observed current ${asset.current_version} minimum ${asset.minimum_version} minimum_migration_count ${asset.minimum_migration_count} journal ${asset.migrations.length}. A schema-35/journal-42 artifact is refused and leaving schema 35 is NOT compliant`);
  }
  const tail = asset.migrations[asset.migrations.length - 1];
  if (tail?.id !== RECOVERY_A_BASELINE_TAIL) {
    refuse(`Recovery-A candidate journal must end at ${RECOVERY_A_BASELINE_TAIL}; observed ${tail?.id ?? 'absent'}`);
  }
  if (asset.migrations.some((migration) => migration.id === RECOVERY_A_RETIRED_MIGRATION.tag
    || migration.sha256 === RECOVERY_A_RETIRED_MIGRATION.hash)) {
    refuse('Recovery-A candidate journal still carries 0041_service_actions; the candidate must be schema 34/journal 41');
  }
  return asset;
}

const RECOVERY_A_EVIDENCE_FIELDS = Object.freeze(['result', 'code', 'service_commit', 'image_digest',
  'snapshot_identifier', 'maintenance_window_id', 'captured_at', 'schema_version', 'journal_rows',
  'journal_row_0041', 'local_journal_length', 'catalog', 'counts', 'active_work', 'preservation',
  'preservation_digest']);
const RECOVERY_A_JOURNAL_ROW_FIELDS = Object.freeze(['id', 'hash', 'created_at']);
const RECOVERY_A_CATALOG_FIELDS = Object.freeze(['table', 'columns', 'constraints', 'indexes',
  'columns_total', 'constraints_total', 'indexes_total', 'tables_total',
  'columns_digest', 'constraints_digest', 'indexes_digest', 'tables_digest']);
const RECOVERY_A_COUNT_FIELDS = Object.freeze(['service_actions_rows',
  'outfit_generations_service_action_links', 'async_tasks_service_action_links',
  'legacy_action_tasks', 'legacy_action_generations']);
const RECOVERY_A_ACTIVE_WORK_FIELDS = Object.freeze(['non_terminal_tasks', 'active_generations',
  'reserved_upload_reservations']);
const RECOVERY_A_COMPLETED_FIELDS = Object.freeze(['result', 'code', 'service_commit', 'image_digest',
  'snapshot_identifier', 'maintenance_window_id', 'from_schema_version', 'to_schema_version',
  'journal_rows_before', 'journal_rows_after', 'deleted_journal_id', 'preservation_digest']);

/**
 * The Service `reverse-0041` preservation map value is `<rowcount>:<md5hex>`
 * (`computePreservationDigest` in Service `src/ops/reverse-0041.ts`: count(*)::text
 * plus md5(string_agg(h, '' ORDER BY h)), with an empty suffix for a zero-row
 * table). It is a counted digest, never a bare hash.
 */
const PRESERVATION_VALUE = /^(0|[1-9][0-9]*):([0-9a-f]{32})?$/;
export function assertRecoveryAPreservationValue(value, label) {
  if (typeof value !== 'string') throw new Error(`Invalid Recovery-A preservation value for ${label}`);
  const match = PRESERVATION_VALUE.exec(value);
  if (!match) {
    throw new Error(`Invalid Recovery-A preservation value for ${label}; expected the Service counted digest <rowcount>:<md5hex>, not a bare hash`);
  }
  const count = Number(match[1]);
  const digest = match[2] ?? '';
  if (!Number.isSafeInteger(count)) throw new Error(`Invalid Recovery-A preservation row count for ${label}`);
  if (count === 0 && digest !== '') {
    throw new Error(`Invalid Recovery-A preservation value for ${label}; a zero-row table has an empty digest suffix`);
  }
  if (count > 0 && digest.length !== 32) {
    throw new Error(`Invalid Recovery-A preservation value for ${label}; a non-empty table needs its 32-hex md5 suffix`);
  }
  return value;
}

/** The `preservation_digest` the Service prints: sha256 of sorted `table:value` lines. */
export function reverse0041PreservationDigest(preservation) {
  if (!preservation || typeof preservation !== 'object' || Array.isArray(preservation)
    || Object.keys(preservation).length === 0) {
    throw new Error('Recovery-A evidence preservation map is missing or empty');
  }
  const keys = Object.keys(preservation).sort();
  for (const table of keys) assertRecoveryAPreservationValue(preservation[table], table);
  return sha256(keys.map((table) => `${table}:${preservation[table]}`).join('\n'));
}

function requireNonEmpty(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid Recovery-A ${label}`);
  return value;
}

/**
 * Strictly validate the real `reverse_0041_evidence` stdout record (Service PR #218).
 * Checks identity/confirmation binding, schema 35 / 42 rows / 41-entry local journal,
 * exact 0041 journal row hash+created_at, the exact 0041 catalog counts/digests,
 * zero action rows/links/legacy action residue, and the self-consistent preservation
 * digest. Active ordinary work is recorded, not a refusal.
 */
export function validateReverse0041Evidence(evidence, { release, inputs } = {}) {
  exact(evidence, RECOVERY_A_EVIDENCE_FIELDS, 'reverse_0041_evidence');
  if (evidence.result !== RECOVERY_A_EVIDENCE_RESULT || evidence.code !== 'REVERSE_0041_EVIDENCE') {
    throw new Error('Unknown reverse_0041_evidence identity');
  }
  matches(evidence.service_commit, SHA, 'Recovery-A evidence service commit');
  matches(evidence.image_digest, DIGEST, 'Recovery-A evidence image digest');
  requireNonEmpty(evidence.snapshot_identifier, 'evidence snapshot_identifier');
  requireNonEmpty(evidence.maintenance_window_id, 'evidence maintenance_window_id');
  if (typeof evidence.captured_at !== 'string' || !Number.isFinite(Date.parse(evidence.captured_at))
    || new Date(evidence.captured_at).toISOString() !== evidence.captured_at) {
    throw new Error('Invalid Recovery-A evidence captured_at');
  }
  if (release && (evidence.service_commit !== release.serviceCommit || evidence.image_digest !== release.imageDigest)) {
    refuse('Recovery-A evidence was produced by a different Service artifact than the reviewed candidate identity');
  }
  if (inputs && (evidence.snapshot_identifier !== inputs.snapshot_identifier
    || evidence.maintenance_window_id !== inputs.maintenance_window_id)) {
    refuse('Recovery-A evidence names a different snapshot or maintenance window than the explicit dispatch inputs');
  }
  if (evidence.schema_version !== 35 || evidence.journal_rows !== 42 || evidence.local_journal_length !== 41) {
    refuse(`Recovery-A evidence must be schema 35 / journal 42 with the 41-entry candidate journal; observed schema ${String(evidence.schema_version)} rows ${String(evidence.journal_rows)} local_journal_length ${String(evidence.local_journal_length)}`);
  }
  exact(evidence.journal_row_0041, RECOVERY_A_JOURNAL_ROW_FIELDS, 'reverse_0041_evidence journal_row_0041');
  integer(evidence.journal_row_0041.id, 'Recovery-A evidence journal_row_0041.id', 1);
  matches(evidence.journal_row_0041.hash, HASH, 'Recovery-A evidence journal_row_0041.hash');
  integer(evidence.journal_row_0041.created_at, 'Recovery-A evidence journal_row_0041.created_at', 0);
  if (evidence.journal_row_0041.hash !== RECOVERY_A_RETIRED_MIGRATION.hash
    || evidence.journal_row_0041.created_at !== RECOVERY_A_RETIRED_MIGRATION.created_at) {
    refuse('Recovery-A evidence journal_row_0041 is not the exact 0041_service_actions hash and created_at');
  }
  exact(evidence.catalog, RECOVERY_A_CATALOG_FIELDS, 'reverse_0041_evidence catalog');
  if (evidence.catalog.table !== RECOVERY_A_CATALOG_EXPECTATION.table
    || evidence.catalog.columns !== RECOVERY_A_CATALOG_EXPECTATION.columns
    || evidence.catalog.constraints !== RECOVERY_A_CATALOG_EXPECTATION.constraints
    || evidence.catalog.indexes !== RECOVERY_A_CATALOG_EXPECTATION.indexes) {
    refuse('Recovery-A evidence catalog does not name the exact 0041 additions: table service_actions, 31 columns, 8 constraints, 10 indexes');
  }
  for (const [name, minimum] of [['columns_total', 31], ['constraints_total', 8],
    ['indexes_total', 10], ['tables_total', 1]]) {
    integer(evidence.catalog[name], `Recovery-A evidence catalog.${name}`, minimum);
  }
  for (const name of ['columns_digest', 'constraints_digest', 'indexes_digest', 'tables_digest']) {
    matches(evidence.catalog[name], HASH, `Recovery-A evidence catalog.${name}`);
  }
  exact(evidence.counts, RECOVERY_A_COUNT_FIELDS, 'reverse_0041_evidence counts');
  for (const field of RECOVERY_A_COUNT_FIELDS) integer(evidence.counts[field], `Recovery-A evidence counts.${field}`, 0);
  const nonzero = RECOVERY_A_COUNT_FIELDS.filter((field) => evidence.counts[field] !== 0);
  if (nonzero.length) {
    refuse(`Recovery-A evidence reports nonzero ${nonzero.map((field) => `${field}=${evidence.counts[field]}`).join(', ')}; Recovery-A requires exactly zero service_actions rows in any status, zero non-null service_action_id links and zero legacy action-shaped residue`);
  }
  exact(evidence.active_work, RECOVERY_A_ACTIVE_WORK_FIELDS, 'reverse_0041_evidence active_work');
  for (const field of RECOVERY_A_ACTIVE_WORK_FIELDS) integer(evidence.active_work[field], `Recovery-A evidence active_work.${field}`, 0);
  matches(evidence.preservation_digest, HASH, 'Recovery-A evidence preservation_digest');
  if (reverse0041PreservationDigest(evidence.preservation) !== evidence.preservation_digest) {
    refuse('Recovery-A evidence preservation map does not hash to preservation_digest');
  }
  return evidence;
}

/**
 * Parse the Service one-shot's stdout. Every non-empty line must be one JSON
 * object. Allowed shapes: optional evidence then exactly one result, or a single
 * result-only line for gates that refuse before the evidence is printed. Two
 * evidence lines, a result before evidence, extra lines or anything else refuse.
 */
export function parseReverse0041Stdout(stdout) {
  let lines;
  if (typeof stdout === 'string') lines = stdout.split(/\r?\n/);
  else if (Array.isArray(stdout)) lines = stdout;
  else throw new Error('Recovery-A stdout is not a string or line array');
  const records = [];
  for (const [index, line] of lines.entries()) {
    if (typeof line !== 'string') throw new Error(`Recovery-A stdout line ${index + 1} is not a string`);
    if (line.trim() === '') continue;
    let value;
    try { value = parseJson(line); } catch (error) { throw new Error(`Recovery-A stdout line ${index + 1} is not one canonical JSON line: ${error?.message ?? error}`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Recovery-A stdout line ${index + 1} is not a JSON object`);
    records.push(value);
  }
  if (records.length === 0) throw new Error('Recovery-A stdout carried no result line');
  if (records.length > 2) throw new Error(`Recovery-A stdout carried ${records.length} lines; only one evidence and one result are allowed`);
  let evidence = null;
  let result;
  if (records.length === 2) {
    if (records[0].result !== RECOVERY_A_EVIDENCE_RESULT) {
      throw new Error('Recovery-A stdout must print reverse_0041_evidence before its single result line');
    }
    evidence = records[0];
    result = records[1];
  } else {
    result = records[0];
    if (result.result === RECOVERY_A_EVIDENCE_RESULT) throw new Error('Recovery-A stdout carried reverse_0041_evidence with no result line');
  }
  return { evidence, result };
}

/**
 * Validate the one result line against the process exit code and, for a
 * completed result, against the already-validated evidence line.
 */
export function validateReverse0041Result(result, { exitCode, release, inputs, evidence } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Recovery-A result is not an object');
  if (typeof result.code !== 'string' || result.code.length === 0) throw new Error('Invalid Recovery-A result code');
  if (result.result === RECOVERY_A_COMPLETED_RESULT) {
    exact(result, RECOVERY_A_COMPLETED_FIELDS, 'reverse_0041_completed');
    if (result.code !== RECOVERY_A_OK) throw new Error(`reverse_0041_completed code ${result.code} is not ${RECOVERY_A_OK}`);
    if (!evidence) throw new Error('reverse_0041_completed requires the preceding reverse_0041_evidence line');
    validateReverse0041Evidence(evidence, { release, inputs });
    if (result.service_commit !== evidence.service_commit || result.image_digest !== evidence.image_digest
      || result.snapshot_identifier !== evidence.snapshot_identifier
      || result.maintenance_window_id !== evidence.maintenance_window_id) {
      refuse('reverse_0041_completed does not name the same Service artifact, snapshot and maintenance window as its evidence line');
    }
    if (release && (result.service_commit !== release.serviceCommit || result.image_digest !== release.imageDigest)) {
      refuse('reverse_0041_completed names a different Service artifact than the reviewed candidate identity');
    }
    if (inputs && (result.snapshot_identifier !== inputs.snapshot_identifier
      || result.maintenance_window_id !== inputs.maintenance_window_id)) {
      refuse('reverse_0041_completed names a different snapshot or maintenance window than the explicit dispatch inputs');
    }
    if (result.from_schema_version !== 35 || result.to_schema_version !== 34
      || result.journal_rows_before !== 42 || result.journal_rows_after !== 41) {
      refuse('reverse_0041_completed does not report the exact 35/42 → 34/41 transition');
    }
    integer(result.deleted_journal_id, 'reverse_0041_completed deleted_journal_id', 1);
    if (result.deleted_journal_id !== evidence.journal_row_0041.id) {
      refuse('reverse_0041_completed deleted_journal_id does not equal the evidence journal_row_0041.id');
    }
    matches(result.preservation_digest, HASH, 'reverse_0041_completed preservation_digest');
    if (result.preservation_digest !== evidence.preservation_digest) {
      refuse('reverse_0041_completed preservation_digest differs from the pre-change evidence');
    }
    if (exitCode !== RECOVERY_A_EXIT.completed) throw new Error(`reverse_0041_completed requires exit 0, observed ${String(exitCode)}`);
    return 'completed';
  }
  if (result.result === RECOVERY_A_REFUSED_RESULT || result.result === RECOVERY_A_INDETERMINATE_RESULT) {
    if (typeof result.reason !== 'string') throw new Error('Invalid Recovery-A result reason');
    if (result.changed !== false) throw new Error('Recovery-A result changed must be false');
    if (result.result === RECOVERY_A_REFUSED_RESULT) {
      if (result.committed !== false) throw new Error('reverse_0041_refused committed must be false');
      if (exitCode !== RECOVERY_A_EXIT.refused) throw new Error(`reverse_0041_refused requires exit 2, observed ${String(exitCode)}`);
      return 'refused';
    }
    if (result.committed !== true) throw new Error('reverse_0041_indeterminate committed must be true');
    if (exitCode !== RECOVERY_A_EXIT.indeterminate) throw new Error(`reverse_0041_indeterminate requires exit 3, observed ${String(exitCode)}`);
    return 'indeterminate';
  }
  throw new Error(`Unknown Recovery-A result ${String(result.result)}`);
}

/**
 * Validate the post-state `anywear_applied_schema` record read through the
 * candidate Service image's existing read-only verify command: schema 34,
 * journal 41, local journal 41, and each applied row equal to the sealed
 * candidate migration (tag/hash/created_at). The first-41 preservation is the
 * Service transaction's own post-commit verification; this is Infra's read-only
 * confirmation that the committed state is exactly the schema-34 candidate.
 */
export function assertRecoveryAPostSchema(record, { asset }) {
  validateSchemaAsset(asset);
  validateAppliedSchemaRecord(record);
  if (record.journal_table_present !== true || record.applied_schema_version !== 34
    || record.applied.length !== 41 || record.local_journal_length !== 41) {
    refuse(`Recovery-A post-state must be the read-only applied schema record schema 34/journal 41: table ${String(record.journal_table_present)} version ${String(record.applied_schema_version)} rows ${record.applied.length} local_journal ${record.local_journal_length}`);
  }
  for (let index = 0; index < 41; index++) {
    const row = record.applied[index];
    const migration = asset.migrations[index];
    if (row?.tag !== migration.id || row.hash !== migration.sha256 || row.created_at !== migration.created_at) {
      refuse(`Recovery-A post-state applied journal row ${index} does not match the sealed candidate migration ${migration.id}`);
    }
  }
  return record;
}

/**
 * Verify the recorded snapshot attestation against RDS before any DDL (the prior
 * #554 evidence re-reviewed under #559; nothing is executed here).
 */
export async function verifyRecoveryASnapshot(io, inputs, { nowMs } = {}) {
  const platform = await describeStack(io, PLATFORM_STACK);
  const host = outputValue(platform, 'DatabaseHost');
  if (typeof host !== 'string' || host.length === 0) {
    throw new Error(`Recovery-A requires the ${PLATFORM_STACK} DatabaseHost output to identify the Aurora cluster`);
  }
  const clusterResponse = await io.aws(['rds', 'describe-db-clusters']);
  const clusters = clusterResponse?.DBClusters;
  if (!Array.isArray(clusters)) throw new Error('Recovery-A could not read the Aurora clusters');
  const matching = clusters.filter((cluster) => cluster?.Endpoint === host);
  if (matching.length !== 1) {
    throw new Error(`Recovery-A requires exactly one Aurora cluster with endpoint ${host}; observed ${matching.length}`);
  }
  const cluster = matching[0];
  const clusterId = cluster.DBClusterIdentifier;
  if (typeof clusterId !== 'string' || clusterId.length === 0) {
    throw new Error('Recovery-A could not identify the Beta Aurora cluster');
  }
  if (!String(cluster.Engine ?? '').startsWith('aurora-postgresql')) {
    throw new Error(`Recovery-A requires an aurora-postgresql cluster; observed ${cluster.Engine ?? 'unstated'}`);
  }
  const snapshotResponse = await io.aws(['rds', 'describe-db-cluster-snapshots',
    '--db-cluster-snapshot-identifier', inputs.snapshot_identifier]);
  const snapshots = snapshotResponse?.DBClusterSnapshots;
  if (!Array.isArray(snapshots) || snapshots.length !== 1) {
    throw new Error(`Recovery-A requires snapshot ${inputs.snapshot_identifier} to resolve to exactly one Aurora cluster snapshot; `
      + `observed ${Array.isArray(snapshots) ? snapshots.length : 'no list'}`);
  }
  const snapshot = snapshots[0];
  if (snapshot.DBClusterSnapshotIdentifier !== inputs.snapshot_identifier) {
    throw new Error(`Recovery-A snapshot response names ${snapshot.DBClusterSnapshotIdentifier ?? 'nothing'}, not ${inputs.snapshot_identifier}`);
  }
  if (snapshot.Status !== 'available') {
    throw new Error(`Recovery-A requires snapshot ${inputs.snapshot_identifier} to be available; observed ${snapshot.Status ?? 'unstated'}`);
  }
  if (snapshot.DBClusterIdentifier !== clusterId) {
    throw new Error(`Recovery-A snapshot ${inputs.snapshot_identifier} belongs to ${snapshot.DBClusterIdentifier ?? 'no cluster'}, not ${clusterId}`);
  }
  if (!['manual', 'automated'].includes(snapshot.SnapshotType)) {
    throw new Error(`Recovery-A requires a manual or automated cluster snapshot; observed ${snapshot.SnapshotType ?? 'unstated'}`);
  }
  if (!String(snapshot.Engine ?? '').startsWith('aurora-postgresql')) {
    throw new Error(`Recovery-A snapshot engine is ${snapshot.Engine ?? 'unstated'}, not aurora-postgresql`);
  }
  const createdAt = Date.parse(snapshot.SnapshotCreateTime);
  const clock = nowMs ?? (typeof io.now === 'function' ? io.now() : Date.now());
  if (!Number.isFinite(createdAt) || createdAt > clock) {
    throw new Error(`Recovery-A requires snapshot ${inputs.snapshot_identifier} to be created no later than this run; observed ${snapshot.SnapshotCreateTime ?? 'unstated'}`);
  }
  return {
    snapshot_identifier: inputs.snapshot_identifier,
    snapshot_arn: snapshot.DBClusterSnapshotArn ?? null,
    snapshot_created_at: snapshot.SnapshotCreateTime,
    cluster_identifier: clusterId,
  };
}

/** A non-zero one-shot exit whose Service result is indeterminate (commit outcome unknown), never a success. */
export class RecoveryAIndeterminateError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'RecoveryAIndeterminateError';
    this.indeterminate = true;
    this.committed = true;
  }
}

function recoveryRevision(release) {
  exact(release, ['releaseTag', 'serviceCommit', 'imageDigest'], 'Recovery-A service release');
  if (typeof release.releaseTag !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(release.releaseTag)) {
    throw new Error('Invalid Recovery-A Service release tag');
  }
  matches(release.serviceCommit, SHA, 'Recovery-A Service commit');
  return { commit: release.serviceCommit, digest: matches(release.imageDigest, DIGEST, 'Recovery-A Service image digest') };
}

/**
 * The candidate Recovery-A operation. Requires the separate operation name, the
 * explicit authorization flag + maintenance window + snapshot, the sealed
 * schema-34/journal-41 candidate asset, quiescence and a verified snapshot, then
 * launches the Service-owned `node dist/reverse-0041.js` one-shot exactly once
 * through the caller-supplied `launch` boundary (there is no dispatch wiring).
 *
 * `launch(io, { revision, inputs, asset, command })` must resolve to
 * `{ exitCode, stdout }` for that one process. `readPostState` resolves the
 * read-only `anywear_applied_schema` record for a completed result; without it a
 * completed result is never reported as success. The Service result's refused and
 * indeterminate classes never become success here.
 */
export async function runRecoveryACandidate({
  io, env, release, asset,
  launch, readPostState,
  assertQuiescence = assertRecoveryAQuiescence,
  verifySnapshot = verifyRecoveryASnapshot,
  nowMs,
} = {}) {
  const inputs = recoveryAAuthorization(env);
  const revision = recoveryRevision(release);
  assertRecoveryACandidateAsset(asset);
  if (typeof launch !== 'function') {
    throw new Error('Recovery-A requires the Service-owned one-shot launch returning {exitCode, stdout}; refusing with nothing launched');
  }
  const quiescence = await assertQuiescence(io);
  const snapshot = await verifySnapshot(io, inputs, { nowMs });
  let outcome;
  try {
    outcome = await launch(io, { revision, inputs, asset, command: RECOVERY_A_CANDIDATE.service_command });
  } catch (error) {
    throw new Error(`Recovery-A one-shot launch threw before returning stdout/exit evidence; no success is claimed and the run must not be retried blindly: ${error?.message ?? error}`, { cause: error });
  }
  const exitCode = outcome?.exitCode;
  if (!Number.isSafeInteger(exitCode)) throw new Error('Recovery-A one-shot returned no integer exit code');
  const { evidence, result } = parseReverse0041Stdout(outcome?.stdout);
  if (evidence) validateReverse0041Evidence(evidence, { release, inputs });
  const kind = validateReverse0041Result(result, { exitCode, release, inputs, evidence });
  if (kind === 'refused') {
    throw new Error(`Recovery-A refused before any change (exit 2, ${result.code}): ${result.reason}; changed=false committed=false; zero DDL ran`);
  }
  if (kind === 'indeterminate') {
    throw new RecoveryAIndeterminateError(`Recovery-A indeterminate (exit 3, ${result.code}): ${result.reason}; committed=true changed=false. Do NOT retry blindly; operator review is required`);
  }
  if (typeof readPostState !== 'function') {
    throw new Error('Recovery-A result is reverse_0041_completed but Infra has no read-only post-state schema verification; refusing to report success without it');
  }
  const post = await readPostState({ io, revision, asset, evidence, result });
  assertRecoveryAPostSchema(post, { asset });
  return {
    operation: RECOVERY_A_CANDIDATE.operation,
    maintenance_window_id: inputs.maintenance_window_id,
    snapshot_identifier: inputs.snapshot_identifier,
    release: { tag: release.releaseTag, serviceCommit: release.serviceCommit, imageDigest: release.imageDigest },
    quiescence, snapshot, evidence, result, exit_code: exitCode, post_state: post,
    schema: { from: 35, to: 34 }, journal: { from: 42, to: 41 },
  };
}

// ---------------------------------------------------------------------------
// A2 follow-up (Meta PR #429, merge e465264bd08ec19fe106bbf52a057307b95e4892):
// Agent schema 8 → 9 with two nullable `chat.reply_attempts` checkpoint pointer
// columns (`claim_checkpoint_id`, `candidate_checkpoint_id`). Service remains
// schema 34/journal 41; the official saver setup/tables/migrations are unchanged.
// Old schema-8 Agent artifacts are refused by the sealed schema tuple and a
// schema-8 /chat/health response is refused. RESIDUAL (escalated): the already-
// built schema-8 binary's readiness only checks applied count < MINIMUM and would
// treat a schema-9 database with 9 applied migrations as ready; no approved
// DDL/readiness trick changes that. The drain/quiescence gate below is the
// enforcement point. An existing schema-8 database is migrated only through the
// separately authorized writer-drain/cutover gate (zero pending/running reply
// attempts owned by an old schema-8 binary, plus proven old-writer quiescence);
// ordinary deploy-agent refuses an automatic existing-database 8→9 migration.
// ---------------------------------------------------------------------------
export const AGENT_SCHEMA8_TO_9 = Object.freeze({
  from_schema_version: 8,
  to_schema_version: 9,
  from_journal_length: 8,
  to_journal_length: 9,
  migration_idx: 8,
  table: 'chat.reply_attempts',
  added_columns: Object.freeze(['claim_checkpoint_id', 'candidate_checkpoint_id']),
});

export const AGENT_SCHEMA9_CUTOVER_CANDIDATE = Object.freeze({
  operation: 'cutover-agent-schema9',
  family: 'agent-migrate',
  automatic: false,
  dispatch: null,
  authorization_environment: 'AGENT_SCHEMA9_CUTOVER_AUTHORIZED',
  maintenance_environment: 'AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID',
});

/**
 * Validate the sealed Agent schema asset against the A2 tuple: current 9,
 * minimum 9, minimum_migration_count 9 and a 9-entry journal. A schema-8 asset
 * (or any other count) refuses; old schema-8 artifacts are quarantined.
 */
export function assertAgentSchema9Asset(asset) {
  validateAgentSchemaAsset(asset);
  if (asset.current_version !== 9 || asset.minimum_version !== 9
    || asset.minimum_migration_count !== 9 || asset.migrations.length !== 9
    || asset.journal.entries.length !== 9) {
    refuse(`Agent schema asset is not the A2 schema-9 tuple: current ${String(asset.current_version)}, minimum ${String(asset.minimum_version)}, minimum_migration_count ${String(asset.minimum_migration_count)}, migrations ${asset.migrations.length}, journal entries ${asset.journal.entries.length}; expected 9/9/9/9/9. Old schema-8 artifacts are refused`);
  }
  return asset;
}

/** Explicit authorization flag + maintenance window for the separate schema 8→9 cutover candidate. */
export function agentSchema9CutoverAuthorization(env = process.env) {
  if (env.INFRA_OPERATION !== AGENT_SCHEMA9_CUTOVER_CANDIDATE.operation) {
    refuse(`Agent schema 8→9 cutover runs only as the separate ${AGENT_SCHEMA9_CUTOVER_CANDIDATE.operation} candidate operation, not ${String(env.INFRA_OPERATION ?? 'unstated')}; ordinary deploy-agent and migrate never invoke it`);
  }
  if (env.AGENT_SCHEMA9_CUTOVER_AUTHORIZED !== 'true') {
    refuse('Agent schema 8→9 cutover requires AGENT_SCHEMA9_CUTOVER_AUTHORIZED=true: an explicit operator/user authorization after exact review; without it nothing is launched');
  }
  const window = env.AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID ?? '';
  if (!MAINTENANCE_WINDOW_ID.test(window)) {
    refuse('Agent schema 8→9 cutover requires AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID (the recorded maintenance window)');
  }
  return Object.freeze({ operation: AGENT_SCHEMA9_CUTOVER_CANDIDATE.operation, maintenance_window_id: window });
}

export const AGENT_SCHEMA9_DRAIN_EVIDENCE_RECORD_TYPE = 'anywear_agent_schema9_drain_evidence';
const AGENT_SCHEMA9_DRAIN_EVIDENCE_FIELDS = Object.freeze(['schema_version', 'record_type', 'agent_commit',
  'image_digest', 'applied_schema_version', 'applied_journal_length', 'pending_reply_attempts',
  'running_reply_attempts', 'captured_at']);

/**
 * Candidate drain evidence (field names await the Agent owner's confirmation):
 * a read-only observation of the pre-cutover schema-8 database. It must prove
 * the applied journal is still 8/8 and that zero reply attempts are pending or
 * running, so no active/pending attempt can belong to an old schema-8 binary.
 * `agent_commit`/`image_digest` identify that old deployed schema-8 binary.
 */
export function validateAgentSchema9DrainEvidence(drain) {
  exact(drain, AGENT_SCHEMA9_DRAIN_EVIDENCE_FIELDS, 'Agent schema-9 drain evidence');
  if (drain.record_type !== AGENT_SCHEMA9_DRAIN_EVIDENCE_RECORD_TYPE || drain.schema_version !== 1) {
    throw new Error('Unknown Agent schema-9 drain evidence record; it is never guessed');
  }
  matches(drain.agent_commit, SHA, 'Agent schema-9 drain evidence agent_commit');
  matches(drain.image_digest, DIGEST, 'Agent schema-9 drain evidence image_digest');
  if (drain.applied_schema_version !== 8 || drain.applied_journal_length !== 8) {
    refuse(`Agent schema 8→9 drain evidence must be the pre-cutover applied schema 8/journal 8; observed ${String(drain.applied_schema_version)}/${String(drain.applied_journal_length)}`);
  }
  integer(drain.pending_reply_attempts, 'Agent schema-9 drain pending_reply_attempts', 0);
  integer(drain.running_reply_attempts, 'Agent schema-9 drain running_reply_attempts', 0);
  if (drain.pending_reply_attempts !== 0 || drain.running_reply_attempts !== 0) {
    refuse(`Agent schema 8→9 cutover requires no active/pending reply attempts owned by an old schema-8 binary: pending ${drain.pending_reply_attempts}, running ${drain.running_reply_attempts}; drain them before any migration`);
  }
  if (typeof drain.captured_at !== 'string' || !Number.isFinite(Date.parse(drain.captured_at))
    || new Date(drain.captured_at).toISOString() !== drain.captured_at) {
    throw new Error('Invalid Agent schema-9 drain evidence captured_at');
  }
  return drain;
}

/**
 * The A2 writer-drain/cutover gate. It accepts only an Agent schema-9 asset
 * over the exact pre-cutover schema-8 applied prefix (8 rows matching the
 * candidate's first 8 migrations, a 9-entry local journal), zero pending/running
 * reply attempts, the old schema-8 binary identity in the drain evidence, and
 * proven old-writer quiescence (all services 0/0/0, zero RUNNING tasks). Any
 * other schema (including already 9, 7, or a partially applied journal) refuses.
 */
export function assertAgentSchema8To9CutoverGate({ asset, applied, drain, quiescence, deployed } = {}) {
  assertAgentSchema9Asset(asset);
  validateAppliedSchemaRecord(applied);
  if (applied.journal_table_present !== true
    || applied.applied_schema_version !== 8
    || applied.applied.length !== 8
    || applied.local_journal_length !== 9) {
    refuse(`Agent schema 8→9 cutover requires the pre-cutover schema 8 applied record with exactly 8 applied rows and local_journal_length 9; observed table ${String(applied.journal_table_present)} version ${String(applied.applied_schema_version)} rows ${applied.applied.length} local_journal_length ${String(applied.local_journal_length)}. Any schema mismatch refuses`);
  }
  for (let index = 0; index < 8; index++) {
    const row = applied.applied[index];
    const migration = asset.migrations[index];
    if (row?.tag !== migration.id || row.hash !== migration.sha256 || row.created_at !== migration.created_at) {
      refuse(`Agent schema 8→9 cutover applied journal row ${index} does not match the sealed schema-9 candidate migration ${migration.id}`);
    }
  }
  validateAgentSchema9DrainEvidence(drain);
  if (deployed) {
    if (drain.agent_commit !== deployed.agentCommit || drain.image_digest !== deployed.imageDigest) {
      refuse('Agent schema 8→9 drain evidence does not name the currently deployed old schema-8 Agent binary (agent_commit/image_digest mismatch)');
    }
  }
  if (!quiescence || quiescence.running_tasks !== 0 || quiescence.services?.scaled_to_zero !== true) {
    refuse('Agent schema 8→9 cutover requires proven old-writer quiescence: all Agent/Runtime services scaled to 0/0/0 and zero RUNNING tasks (no old schema-8 writer may still be admitting or running)');
  }
  return {
    schema: { from: 8, to: 9 }, journal: { from: 8, to: 9 },
    drained_reply_attempts: { pending: 0, running: 0 },
    old_binary: { agent_commit: drain.agent_commit, image_digest: drain.image_digest },
    quiescence,
  };
}

/** Post-cutover read-only applied schema must be exactly the 9-entry schema-9 candidate. */
export function assertAgentSchema9PostState(applied, { asset } = {}) {
  assertAgentSchema9Asset(asset);
  validateAppliedSchemaRecord(applied);
  if (applied.journal_table_present !== true || applied.applied_schema_version !== 9
    || applied.applied.length !== 9 || applied.local_journal_length !== 9) {
    refuse(`Agent schema 8→9 cutover post-state must be applied schema 9 with 9 applied rows and local_journal_length 9; observed table ${String(applied.journal_table_present)} version ${String(applied.applied_schema_version)} rows ${applied.applied.length} local_journal_length ${String(applied.local_journal_length)}`);
  }
  for (let index = 0; index < 9; index++) {
    const row = applied.applied[index];
    const migration = asset.migrations[index];
    if (row?.tag !== migration.id || row.hash !== migration.sha256 || row.created_at !== migration.created_at) {
      refuse(`Agent schema 8→9 cutover post-state applied journal row ${index} does not match the sealed candidate migration ${migration.id}`);
    }
  }
  return applied;
}

// ---------------------------------------------------------------------------
// Infra-owned read-only collector for the A2 schema 8→9 cutover.
//
// The collector itself issues the read-only SQL through a query channel (the
// Infra-owned Aurora RDS Data API adapter, or an injected read-only source in
// tests); it does not accept a caller-supplied drain evidence payload. It reads
// the deployed old Agent commit/image from the deployed Agent stack parameters,
// observes quiescence before and after the database reads, and only then builds
// the drain evidence record. Authorization env flags are checked separately and
// are never proof.
// ---------------------------------------------------------------------------
export const AGENT_SCHEMA9_COLLECTOR_SQL = Object.freeze({
  journalRelation: "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present",
  journalRows: 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 257',
  replyAttemptCounts: "SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status = 'running')::int AS running FROM chat.reply_attempts",
});

function collectorInteger(value, label, minimum = 0) {
  const number = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`Agent schema-9 collector query returned an invalid ${label}`);
  }
  return number;
}

function collectorRows(result, label) {
  if (!Array.isArray(result)) {
    throw new Error(`Agent schema-9 collector ${label} query returned no row list`);
  }
  return result;
}

/**
 * Execute the collector's own read-only journal queries and build the shared
 * `anywear_applied_schema` record. It uses the candidate's 9-entry journal to
 * derive tags and the applied prefix length exactly like the Agent verify probe;
 * a query error, a non-array/empty-relation result or an over-bound inventory
 * throws (fail closed, no evidence).
 */
export async function readAgentSchema9AppliedSchema(asset, query) {
  assertAgentSchema9Asset(asset);
  if (typeof query !== 'function') {
    throw new Error('Agent schema-9 collector requires the read-only Agent database query channel');
  }
  const relation = collectorRows(await query(AGENT_SCHEMA9_COLLECTOR_SQL.journalRelation), 'journal relation');
  if (relation.length !== 1 || typeof relation[0]?.present !== 'boolean') {
    throw new Error('Agent schema-9 collector journal relation probe must return exactly one boolean present row');
  }
  if (relation[0].present !== true) {
    return { schema_version: 1, record_type: 'anywear_applied_schema', applied_schema_version: null,
      journal_table_present: false, applied: [], local_journal_length: asset.migrations.length };
  }
  const raw = collectorRows(await query(AGENT_SCHEMA9_COLLECTOR_SQL.journalRows), 'journal rows');
  if (raw.length > 256) {
    throw new Error(`Agent schema-9 collector applied journal returned ${raw.length} rows, over the 256-row bound`);
  }
  const rows = raw.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Agent schema-9 collector journal row ${index} is not an object`);
    }
    const id = collectorInteger(row.id, `journal row ${index} id`, 1);
    matches(row.hash, HASH, `Agent schema-9 collector journal row ${index} hash`);
    const createdAt = collectorInteger(row.created_at, `journal row ${index} created_at`, 0);
    const local = asset.migrations.find((migration) => migration.created_at === createdAt
      && migration.sha256 === row.hash);
    return { id, hash: row.hash, created_at: createdAt, tag: local?.id ?? null };
  });
  let prefix = 0;
  for (let index = 0; index < Math.min(rows.length, asset.migrations.length); index++) {
    const migration = asset.migrations[index];
    if (rows[index].created_at === migration.created_at && rows[index].hash === migration.sha256) prefix += 1;
    else break;
  }
  const record = {
    schema_version: 1, record_type: 'anywear_applied_schema',
    applied_schema_version: rows.length === 0 ? null : prefix,
    journal_table_present: true, applied: rows, local_journal_length: asset.migrations.length,
  };
  validateAppliedSchemaRecord(record);
  return record;
}

async function readAgentSchema9ReplyCounts(query) {
  const rows = collectorRows(await query(AGENT_SCHEMA9_COLLECTOR_SQL.replyAttemptCounts), 'reply attempt counts');
  if (rows.length !== 1) {
    throw new Error('Agent schema-9 collector reply-attempt count query must return exactly one row');
  }
  return {
    pending: collectorInteger(rows[0]?.pending, 'pending reply attempt count'),
    running: collectorInteger(rows[0]?.running, 'running reply attempt count'),
  };
}

async function readDeployedAgentIdentityForCutover(io) {
  const stack = await describeStack(io, AGENT_STACK);
  if (stack === undefined || stack.StackName !== AGENT_STACK) {
    throw new Error(`Agent schema 8→9 collector requires the deployed ${AGENT_STACK} metadata; the stack is absent`);
  }
  if (!terminalStackStatuses.has(stack.StackStatus)) {
    throw new Error(`Agent schema 8→9 collector requires a terminal ${AGENT_STACK}; observed ${String(stack.StackStatus)}`);
  }
  const parameter = (key) => (stack.Parameters ?? []).find((entry) => entry?.ParameterKey === key)?.ParameterValue;
  const agentCommit = matches(parameter('AgentCommitSha'), SHA, 'deployed Agent AgentCommitSha');
  const imageDigest = matches(parameter('AgentImageDigest'), DIGEST, 'deployed Agent AgentImageDigest');
  return { agentCommit, imageDigest };
}

/**
 * The Infra-owned trusted read-only collector. It performs every check itself:
 *  1. assert the staged schema-9 asset and the caller's expected old identity;
 *  2. observe old-writer quiescence (all Agent/Runtime services 0/0/0, zero
 *     RUNNING tasks, terminal stacks) BEFORE any database evidence is captured;
 *  3. read the actually deployed Agent commit/image from the Agent stack's
 *     `AgentCommitSha` / `AgentImageDigest` parameters and require the expected
 *     old schema-8 identity;
 *  4. execute the collector's own read-only journal/relation/count SQL through
 *     the supplied query channel and require the exact 8/8 prefix and zero
 *     pending/running reply attempts;
 *  5. re-check quiescence after the reads and require captured_at to be at or
 *     after the quiescence observation and before the hold check (stale/pre-drain
 *     or post-hold evidence refuses);
 *  6. build the drain evidence only from these observed facts and run the gate.
 *
 * No credentials or secret values are returned. A query failure, missing row
 * list, malformed value or a failed quiescence read throws: no evidence exists
 * for a caller to pass around.
 */
export async function collectAgentSchema9CutoverEvidence({
  io, asset, expectedDeployed, query,
  now = typeof io?.now === 'function' ? () => io.now() : () => Date.now(),
  assertQuiescence = assertCheckpointMaintenanceQuiescence,
} = {}) {
  assertAgentSchema9Asset(asset);
  if (typeof query !== 'function') {
    throw new Error('Agent schema 8→9 collector requires a read-only Agent database query channel (Infra-owned RDS Data API adapter or injected read-only source); refusing without proof');
  }
  if (!expectedDeployed || typeof expectedDeployed !== 'object' || Array.isArray(expectedDeployed)) {
    throw new Error('Agent schema 8→9 collector requires the expected old deployed Agent commit and image digest');
  }
  exact(expectedDeployed, ['agentCommit', 'imageDigest'], 'expected deployed schema-8 Agent identity');
  matches(expectedDeployed.agentCommit, SHA, 'expected deployed schema-8 Agent commit');
  matches(expectedDeployed.imageDigest, DIGEST, 'expected deployed schema-8 Agent image digest');

  const quiescenceBefore = await assertQuiescence(io);
  const observedQuiescentMs = Number(now());
  if (!Number.isSafeInteger(observedQuiescentMs) || observedQuiescentMs <= 0) {
    throw new Error('Agent schema-9 collector clock returned an invalid quiescence observation time');
  }
  const deployed = await readDeployedAgentIdentityForCutover(io);
  if (deployed.agentCommit !== expectedDeployed.agentCommit || deployed.imageDigest !== expectedDeployed.imageDigest) {
    refuse(`Agent schema 8→9 collector: the actually deployed old Agent (${deployed.agentCommit} ${deployed.imageDigest}) does not match the expected old schema-8 artifact (${expectedDeployed.agentCommit} ${expectedDeployed.imageDigest})`);
  }
  const applied = await readAgentSchema9AppliedSchema(asset, query);
  const counts = await readAgentSchema9ReplyCounts(query);
  const capturedMs = Number(now());
  if (!Number.isSafeInteger(capturedMs) || capturedMs < observedQuiescentMs) {
    refuse('Agent schema 8→9 collector evidence ordering invalid: database evidence was captured before the quiescence observation (stale/pre-drain evidence refuses)');
  }
  const quiescenceAfter = await assertQuiescence(io);
  const heldMs = Number(now());
  if (!Number.isSafeInteger(heldMs) || heldMs < capturedMs) {
    refuse('Agent schema 8→9 collector evidence ordering invalid: the quiescence hold ended before the evidence was captured');
  }
  const drain = {
    schema_version: 1, record_type: AGENT_SCHEMA9_DRAIN_EVIDENCE_RECORD_TYPE,
    agent_commit: deployed.agentCommit, image_digest: deployed.imageDigest,
    applied_schema_version: applied.applied_schema_version,
    applied_journal_length: applied.applied.length,
    pending_reply_attempts: counts.pending, running_reply_attempts: counts.running,
    captured_at: new Date(capturedMs).toISOString(),
  };
  assertAgentSchema8To9CutoverGate({ asset, applied, drain, quiescence: quiescenceBefore, deployed });
  return { drain, applied, deployed,
    quiescence_before: quiescenceBefore, quiescence_after: quiescenceAfter,
    observed_quiescent_at: new Date(observedQuiescentMs).toISOString(),
    captured_at: drain.captured_at,
    quiescence_held_at: new Date(heldMs).toISOString() };
}

/**
 * Infra-owned read-only Agent database query channel using the Aurora RDS Data
 * API. It resolves the cluster ARN, the deployed Agent DB secret ARN and the
 * database name without ever returning or logging secret values. It is a
 * candidate data source only: the current Platform stack source does not enable
 * the cluster's Data API HTTP endpoint, so ExecuteStatement fails closed until a
 * separately reviewed Platform change enables it. IAM needs rds-data:
 * ExecuteStatement on the cluster ARN and secretsmanager:GetSecretValue on the
 * Agent DB secret (no permission is added by this PR; no operation is wired).
 */
export async function createAgentSchema9RdsDataQuery(io, { platformStack = PLATFORM_STACK } = {}) {
  const platform = await describeStack(io, platformStack);
  if (platform === undefined) throw new Error(`Agent schema-9 collector requires the ${platformStack} outputs`);
  const host = outputValue(platform, 'DatabaseHost');
  const secretArn = outputValue(platform, 'AgentDatabaseSecretArn');
  if (typeof host !== 'string' || host.length === 0) {
    throw new Error(`Agent schema-9 collector requires the ${platformStack} DatabaseHost output`);
  }
  if (typeof secretArn !== 'string' || !/^arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+$/.test(secretArn)) {
    throw new Error(`Agent schema-9 collector requires the ${platformStack} AgentDatabaseSecretArn output`);
  }
  const clusterResponse = await io.aws(['rds', 'describe-db-clusters']);
  const clusters = collectorRows(clusterResponse?.DBClusters, 'cluster inventory');
  const matching = clusters.filter((cluster) => cluster?.Endpoint === host);
  if (matching.length !== 1) {
    throw new Error(`Agent schema-9 collector requires exactly one Aurora cluster with endpoint ${host}; observed ${matching.length}`);
  }
  const cluster = matching[0];
  if (typeof cluster.DBClusterArn !== 'string' || cluster.DBClusterArn.length === 0) {
    throw new Error('Agent schema-9 collector could not read the Aurora cluster ARN');
  }
  // Read the deployed Agent DB secret only to resolve the database name; never
  // return, log or include the secret text/value in any evidence or error.
  const secretResponse = await io.aws(['secretsmanager', 'get-secret-value', '--secret-id', secretArn]);
  if (typeof secretResponse?.SecretString !== 'string') {
    throw new Error('Agent schema-9 collector could not read the Agent database configuration');
  }
  let configuration;
  try { configuration = parseJson(secretResponse.SecretString); }
  catch { throw new Error('Agent schema-9 collector could not parse the Agent database configuration'); }
  if (typeof configuration?.dbname !== 'string' || configuration.dbname.length === 0) {
    throw new Error('Agent schema-9 collector Agent database configuration carries no database name');
  }
  const database = configuration.dbname;
  return async (sql) => {
    if (typeof sql !== 'string' || sql.length === 0) throw new Error('Agent schema-9 collector SQL must be a non-empty string');
    const response = await io.aws(['rds-data', 'execute-statement',
      '--cluster-arn', cluster.DBClusterArn, '--secret-arn', secretArn,
      '--database', database, '--sql', sql, '--format-records-as', 'JSON']);
    if (typeof response?.formattedRecords !== 'string') {
      throw new Error('Agent schema-9 collector RDS Data API query returned no readable formattedRecords (is the cluster Data API HTTP endpoint enabled?)');
    }
    const rows = parseJson(response.formattedRecords);
    if (!Array.isArray(rows)) throw new Error('Agent schema-9 collector RDS Data API rows are not an array');
    return rows;
  };
}

/**
 * Candidate A2 cutover operation. It requires the separate operation name,
 * explicit authorization flag and maintenance window, the schema-9 asset, the
 * expected old deployed schema-8 artifact identity and the trusted read-only
 * collector data sources (an Infra-owned query channel). The collector obtains
 * and verifies real evidence inside this same gated operation: quiescence before
 * capture, deployed-identity match, actual database prefix/counts, quiescence
 * after capture, the gate, one launch of the existing `agent-migrate` vector,
 * a post-state 9/9 read and a final quiescence hold check. It never accepts a
 * caller-supplied drain payload. Not wired into any workflow; ordinary
 * deploy-agent refuses an automatic existing-database 8→9 migration.
 */
export async function runAgentSchema9CutoverCandidate({
  io, env, release, asset, expectedDeployed, query, now,
  assertQuiescence = assertCheckpointMaintenanceQuiescence,
  launch = async (targetIo, revision) => targetIo.oneShot('agent-migrate', revision),
} = {}) {
  const authorization = agentSchema9CutoverAuthorization(env);
  exact(release, ['releaseTag', 'agentCommit', 'imageDigest'], 'Agent schema 8→9 cutover agent release');
  matches(release.releaseTag, /^agent-artifacts-[a-f0-9]{40}$/, 'Agent schema 8→9 cutover agent artifact tag');
  matches(release.agentCommit, SHA, 'Agent schema 8→9 cutover agent commit');
  matches(release.imageDigest, DIGEST, 'Agent schema 8→9 cutover agent image digest');
  assertAgentSchema9Asset(asset);
  if (!expectedDeployed || typeof expectedDeployed !== 'object' || Array.isArray(expectedDeployed)) {
    throw new Error('Agent schema 8→9 cutover requires the expected old deployed schema-8 Agent commit and image digest');
  }
  if (expectedDeployed.agentCommit === release.agentCommit || expectedDeployed.imageDigest === release.imageDigest) {
    refuse('Agent schema 8→9 cutover requires the expected old schema-8 artifact to differ from the schema-9 candidate release');
  }
  if (typeof query !== 'function') {
    throw new Error('Agent schema 8→9 cutover requires the Infra-owned trusted read-only Agent database collector (no caller-supplied drain payload is accepted); refusing with nothing launched');
  }
  const collected = await collectAgentSchema9CutoverEvidence({
    io, asset, expectedDeployed, query, now, assertQuiescence,
  });
  assertAgentSchema8To9CutoverGate({ asset, applied: collected.applied, drain: collected.drain,
    quiescence: collected.quiescence_before, deployed: collected.deployed });
  const revision = { digest: release.imageDigest, commit: release.agentCommit };
  const launched = await launch(io, revision);
  const after = await readAgentSchema9AppliedSchema(asset, query);
  assertAgentSchema9PostState(after, { asset });
  // Admission stayed closed/quiesced through the migration window: the same
  // read-only quiescence observation is taken again after the one-shot.
  const quiescenceHeldAfterMigration = await assertQuiescence(io);
  if (quiescenceHeldAfterMigration.running_tasks !== 0
    || quiescenceHeldAfterMigration.services?.scaled_to_zero !== true) {
    refuse('Agent schema 8→9 cutover lost quiescence during the migration window; the run is failed and must be reviewed');
  }
  return { operation: AGENT_SCHEMA9_CUTOVER_CANDIDATE.operation,
    maintenance_window_id: authorization.maintenance_window_id,
    release: { tag: release.releaseTag, agentCommit: release.agentCommit, imageDigest: release.imageDigest },
    evidence: collected, post_state: after,
    quiescence_held_after_migration: quiescenceHeldAfterMigration,
    one_shot: launched ?? null,
    schema: { from: 8, to: 9 }, journal: { from: 8, to: 9 } };
}

/** The candidate tuple as a plain JSON declaration for release inventory consumers. */
export function checkpointMemoryTupleDeclaration() {
  return JSON.parse(JSON.stringify(CHECKPOINT_MEMORY_TUPLE));
}
