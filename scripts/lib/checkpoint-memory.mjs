import { canonicalJson, exact, matches, integer, HASH, SHA, DIGEST } from './json-contract.mjs';
import { describeStack, terminalStackStatuses, runtimeStack } from './one-writer.mjs';
import { validateAppliedSchemaRecord } from './schema-gate.mjs';
import { validateSchemaAsset } from './schema-asset.mjs';
import {
  AGENT_CHECKPOINTER_MIGRATION_ROWS, AGENT_CHECKPOINTER_READINESS_ROUTES,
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
    schema_version: 8,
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
    agent_schema_versions: Object.freeze([7]),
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

/** Only Agent schema v8 is admitted; the old v7 schema is quarantined. */
export function assertAgentSchemaVersion(version) {
  integer(version, 'Agent schema version', 0);
  if (version !== CHECKPOINT_MEMORY_TUPLE.agent.schema_version) {
    refuse(`Agent schema version ${version} is refused: the checkpoint-memory candidate requires schema 8 (old v7 is quarantined)`);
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
  if (capabilities.min_client_version !== undefined) {
    integer(capabilities.min_client_version, 'checkpoint-memory capabilities min_client_version', 0);
    if (capabilities.min_client_version < 28) refuse('capabilities min_client_version is below 28');
  }
  return capabilities;
}

/** `/chat/health` must expose the #559 protocol and Agent schema version. */
export function assertAgentChatHealth(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid agent chat health response');
  if (body.status !== 'ok') refuse(`agent chat health status is ${String(body.status)}`);
  assertAgentChatFloor(body.minimum_client_version);
  if (body.chat_protocol !== CHECKPOINT_MEMORY_TUPLE.agent.chat_protocol) {
    refuse(`/chat/health chat_protocol ${String(body.chat_protocol)} is not durable-checkpoint-v1`);
  }
  assertAgentSchemaVersion(body.schema_version);
  return body;
}

// ---------------------------------------------------------------------------
// The saver declaration and the database role-separation deviation.
// ---------------------------------------------------------------------------

/**
 * The approved gate requires the runtime role to be limited to DML at the
 * PostgreSQL grant layer. The Agent's shipped artifact declares the honest
 * single database-owner login shared by runtime and migrate; its `ddl` and
 * `calls_setup` booleans describe the task/code path only. This gate therefore
 * FAILS CLOSED for that declaration and names the deviation. It accepts only a
 * declaration whose runtime and migrate logins differ (a hypothetical delta that
 * has not been shipped).
 */
export function assertCheckpointDatabaseRoleSeparation(checkpointer) {
  const roles = checkpointer?.roles;
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) {
    throw new Error('Agent checkpointer declaration carries no roles');
  }
  const { runtime, migrate } = roles;
  if (typeof runtime?.login !== 'string' || typeof migrate?.login !== 'string'
    || runtime.login.length === 0 || migrate.login.length === 0) {
    throw new Error('Agent checkpointer roles must name their PostgreSQL logins');
  }
  if (runtime.ddl !== false || runtime.calls_setup !== false || migrate.ddl !== true || migrate.calls_setup !== true) {
    throw new Error('Agent checkpointer role behavior booleans disagree with the reviewed DDL/setup split');
  }
  if (runtime.login === migrate.login) {
    refuse(`checkpoint-memory role separation is NOT met: roles.runtime.login and roles.migrate.login are both ${runtime.login} (single database-owner login; runtime DDL=${String(runtime.ddl)}, calls_setup=${String(runtime.calls_setup)} describes the task/code path, not PostgreSQL grants). The approved gate requires a runtime role that cannot create or modify schema at the grant layer. This is an open premise/deviation, not an accepted limitation`);
  }
  return { runtime: runtime.login, migrate: migrate.login };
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
  // The Service owns the entry point and transaction; Infra will pin its exact
  // command when the Service owner confirms it. No placeholder command is defined.
  service_command: null,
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
  const window = env.RECOVERY_A_MAINTENANCE_WINDOW_ID ?? '';
  if (!MAINTENANCE_WINDOW_ID.test(window)) {
    refuse('Recovery-A requires RECOVERY_A_MAINTENANCE_WINDOW_ID (the recorded maintenance window)');
  }
  const snapshot = env.RECOVERY_A_SNAPSHOT_IDENTIFIER ?? '';
  if (!SNAPSHOT_IDENTIFIER.test(snapshot)) {
    refuse('Recovery-A requires RECOVERY_A_SNAPSHOT_IDENTIFIER (the recorded Aurora cluster snapshot taken in the schema-35 state)');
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
 * maintenance window, a valid Agent declaration, database role separation and
 * proven quiescence, then launches the existing `agent-migrate` one-shot once.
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
// Service owns the reviewed one-shot transaction and its existing migration lock
// (MIGRATION_LOCK_KEY = 2031001). Infra owns this operation definition and the
// gates around it: explicit authorization, maintenance/quiescence, the sealed
// schema-34/journal-41 Service candidate artifact, a verified pre-change snapshot,
// fresh schema-35/journal-42 evidence, exactly zero action rows/links, the single
// launch, and exact post-verify 34/41 preservation. Service's entry point is NOT
// named here yet — `launch` must be supplied from the Service owner's confirmed
// interface; this module invents no Service command.
// ---------------------------------------------------------------------------
export const RECOVERY_A_RETIRED_MIGRATION = Object.freeze({
  tag: '0041_service_actions',
  hash: 'bdc11b106d3bf3b09e0ecce32d4c4f3d984a30c7eadcc31a1789f8a75cb48765',
  created_at: 1798250761347,
});
export const RECOVERY_A_BASELINE_TAIL = '0040_weather_snapshot_cache_leases';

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

export const RECOVERY_A_EVIDENCE_VERSION = 1;
export const RECOVERY_A_EVIDENCE_RECORD_TYPE = 'anywear_recovery_a_evidence';
const RECOVERY_A_EVIDENCE_FIELDS = Object.freeze(['schema_version', 'record_type', 'service_commit', 'image_digest',
  'journal', 'catalog', 'counts']);
const RECOVERY_A_CATALOG_FIELDS = Object.freeze(['service_actions_table',
  'async_tasks_service_action_id', 'outfit_generations_service_action_id']);
const RECOVERY_A_COUNTS_FIELDS = Object.freeze(['service_actions_rows',
  'async_tasks_service_action_id_non_null', 'outfit_generations_service_action_id_non_null']);

/** Validate the read-only Service-owned Recovery-A evidence envelope. */
export function validateRecoveryAEvidence(evidence) {
  exact(evidence, RECOVERY_A_EVIDENCE_FIELDS, 'Recovery-A evidence');
  if (evidence.schema_version !== RECOVERY_A_EVIDENCE_VERSION
    || evidence.record_type !== RECOVERY_A_EVIDENCE_RECORD_TYPE) {
    throw new Error('Unknown Recovery-A evidence schema; it is never guessed');
  }
  matches(evidence.service_commit, SHA, 'Recovery-A evidence service commit');
  matches(evidence.image_digest, DIGEST, 'Recovery-A evidence image digest');
  validateAppliedSchemaRecord(evidence.journal);
  exact(evidence.catalog, RECOVERY_A_CATALOG_FIELDS, 'Recovery-A catalog evidence');
  for (const field of RECOVERY_A_CATALOG_FIELDS) {
    if (typeof evidence.catalog[field] !== 'boolean') throw new Error(`Invalid Recovery-A catalog ${field}`);
  }
  exact(evidence.counts, RECOVERY_A_COUNTS_FIELDS, 'Recovery-A count evidence');
  for (const field of RECOVERY_A_COUNTS_FIELDS) integer(evidence.counts[field], `Recovery-A count ${field}`, 0);
  return evidence;
}

function assertAppliedJournalRowsMatchAsset(applied, asset, from, count) {
  for (let index = 0; index < count; index++) {
    const row = applied[index];
    const migration = asset.migrations[index];
    if (row?.tag !== migration.id || row.hash !== migration.sha256 || row.created_at !== migration.created_at) {
      throw new Error(`Recovery-A applied journal row ${index} does not match the sealed candidate migration ${migration.id}`);
    }
  }
}

/**
 * Validate the fresh pre-change evidence: candidate image identity, schema
 * 35 / journal 42, the exact 0041 tail (hash/created_at, tag null beyond the
 * 41-entry candidate journal), the 0041 catalog present, and EXACTLY zero
 * service_actions rows in any status plus zero non-null link values. Any
 * nonzero count, mismatch or unreadable evidence refuses before any launch.
 */
export function assertRecoveryAPreState(evidence, { asset, release }) {
  validateRecoveryAEvidence(evidence);
  assertRecoveryACandidateAsset(asset);
  if (evidence.service_commit !== release.serviceCommit || evidence.image_digest !== release.imageDigest) {
    refuse('Recovery-A evidence was read by a different Service artifact than the reviewed candidate identity');
  }
  const journal = evidence.journal;
  if (journal.journal_table_present !== true
    || journal.applied_schema_version !== 35
    || journal.applied.length !== 42
    || journal.local_journal_length !== 41) {
    refuse(`Recovery-A pre-state must be schema 35/journal 42 observed by the 41-entry candidate: `
      + `table ${String(journal.journal_table_present)} version ${String(journal.applied_schema_version)} `
      + `rows ${journal.applied.length} local_journal ${journal.local_journal_length}`);
  }
  assertAppliedJournalRowsMatchAsset(journal.applied, asset, 0, 41);
  const tail = journal.applied[41];
  if (tail.hash !== RECOVERY_A_RETIRED_MIGRATION.hash
    || tail.created_at !== RECOVERY_A_RETIRED_MIGRATION.created_at
    || tail.tag !== null) {
    refuse('Recovery-A pre-state requires the 42nd applied row to be the exact 0041_service_actions row '
      + `(hash ${RECOVERY_A_RETIRED_MIGRATION.hash}, created_at ${RECOVERY_A_RETIRED_MIGRATION.created_at}, tag null against the 41-entry candidate journal); `
      + `observed hash ${tail.hash} created_at ${tail.created_at} tag ${String(tail.tag)}`);
  }
  if (!evidence.catalog.service_actions_table
    || !evidence.catalog.async_tasks_service_action_id
    || !evidence.catalog.outfit_generations_service_action_id) {
    refuse('Recovery-A pre-state requires the complete 0041 catalog: service_actions table, async_tasks.service_action_id and outfit_generations.service_action_id');
  }
  if (evidence.counts.service_actions_rows !== 0
    || evidence.counts.async_tasks_service_action_id_non_null !== 0
    || evidence.counts.outfit_generations_service_action_id_non_null !== 0) {
    refuse('Recovery-A pre-state requires exactly zero service_actions rows in ANY status and zero non-null service_action_id links; '
      + `observed rows ${evidence.counts.service_actions_rows}, async_tasks links ${evidence.counts.async_tasks_service_action_id_non_null}, `
      + `outfit_generations links ${evidence.counts.outfit_generations_service_action_id_non_null}. Anything nonzero stops with zero DDL for a separately reviewed disposition`);
  }
  return evidence;
}

/**
 * Validate the committed post-state: schema 34 / journal 41, the first 41
 * applied rows byte-identical to the pre-change baseline, the 0041 table and
 * both link columns gone, and zero rows/links. Leaving schema 35 is not compliant.
 */
export function assertRecoveryAPostState(evidence, { asset, release, before }) {
  validateRecoveryAEvidence(evidence);
  assertRecoveryACandidateAsset(asset);
  if (evidence.service_commit !== release.serviceCommit || evidence.image_digest !== release.imageDigest) {
    refuse('Recovery-A post-state evidence was read by a different Service artifact than the reviewed candidate identity');
  }
  const journal = evidence.journal;
  if (journal.journal_table_present !== true
    || journal.applied_schema_version !== 34
    || journal.applied.length !== 41
    || journal.local_journal_length !== 41) {
    refuse(`Recovery-A post-state must be schema 34/journal 41: table ${String(journal.journal_table_present)} `
      + `version ${String(journal.applied_schema_version)} rows ${journal.applied.length} local_journal ${journal.local_journal_length}`);
  }
  assertAppliedJournalRowsMatchAsset(journal.applied, asset, 0, 41);
  if (canonicalJson(journal.applied) !== canonicalJson(before.journal.applied.slice(0, 41))) {
    refuse('Recovery-A post-state: the first 41 applied journal rows are not identical to the verified pre-change baseline');
  }
  if (evidence.catalog.service_actions_table
    || evidence.catalog.async_tasks_service_action_id
    || evidence.catalog.outfit_generations_service_action_id) {
    refuse('Recovery-A post-state still reports a 0041 object (service_actions table or a service_action_id column)');
  }
  if (evidence.counts.service_actions_rows !== 0
    || evidence.counts.async_tasks_service_action_id_non_null !== 0
    || evidence.counts.outfit_generations_service_action_id_non_null !== 0) {
    refuse('Recovery-A post-state requires zero service_actions rows and zero non-null service_action_id links');
  }
  return evidence;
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

/** A non-zero one-shot exit whose post-state evidence shows 34/41: never a success. */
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
 * schema-34/journal-41 candidate asset, quiescence, a verified snapshot, fresh
 * pre-state evidence, exactly one launch through the caller-supplied Service
 * interface (no command is invented here), and exact post-state verification.
 */
export async function runRecoveryACandidate({
  io, env, release, asset,
  readEvidence, launch,
  assertQuiescence = assertRecoveryAQuiescence,
  verifySnapshot = verifyRecoveryASnapshot,
  nowMs,
} = {}) {
  const inputs = recoveryAAuthorization(env);
  const revision = recoveryRevision(release);
  assertRecoveryACandidateAsset(asset);
  if (typeof readEvidence !== 'function' || typeof launch !== 'function') {
    throw new Error('Recovery-A requires the Service-owned read-only evidence reader and exact one-shot launch interface; refusing with nothing launched');
  }
  const quiescence = await assertQuiescence(io);
  const snapshot = await verifySnapshot(io, inputs, { nowMs });
  const before = await readEvidence({ io, revision, asset, phase: 'before' });
  assertRecoveryAPreState(before, { asset, release });
  let launched;
  try {
    launched = await launch(io, { revision, inputs, asset, before });
  } catch (error) {
    let after;
    try { after = await readEvidence({ io, revision, asset, phase: 'after-launch-error' }); }
    catch { throw error; }
    try { assertRecoveryAPostState(after, { asset, release, before }); }
    catch {
      // The database still matches the verified pre-change baseline: the
      // Service transaction rolled back; surface the original launch failure.
      throw new Error(`Recovery-A one-shot failed and the post-state is still the schema-35/journal-42 baseline (transaction rolled back): ${error?.message ?? error}`, { cause: error });
    }
    throw new RecoveryAIndeterminateError('Recovery-A one-shot exited non-zero but the post-state evidence is already schema 34/journal 41; the transaction committed or partially committed. Do NOT automatically re-run; operator review is required', { cause: error });
  }
  const after = await readEvidence({ io, revision, asset, phase: 'after' });
  assertRecoveryAPostState(after, { asset, release, before });
  return {
    operation: RECOVERY_A_CANDIDATE.operation,
    maintenance_window_id: inputs.maintenance_window_id,
    snapshot_identifier: inputs.snapshot_identifier,
    release: { tag: release.releaseTag, serviceCommit: release.serviceCommit, imageDigest: release.imageDigest },
    quiescence,
    snapshot,
    before, after, one_shot: launched ?? null,
    schema: { from: 35, to: 34 },
    journal: { from: 42, to: 41 },
  };
}

/** The candidate tuple as a plain JSON declaration for release inventory consumers. */
export function checkpointMemoryTupleDeclaration() {
  return JSON.parse(JSON.stringify(CHECKPOINT_MEMORY_TUPLE));
}
