import { exact, integer, canonicalJson } from './json-contract.mjs';

// Issue #559: the Agent-owned saver/setup/readiness declaration Infra consumes.
//
// The declaration is ONE member of the existing sealed `agent-schema.json` — the
// asset the #415 release already publishes. No fourth sealed asset exists and no
// Agent artifact is rebuilt here. The values the Agent owns (the advisory-lock
// integer, the PostgreSQL role names, the readiness reason vocabulary) are read
// from the sealed declaration; Infra pins only the contract this deliverable was
// reviewed against: official saver package/version, schema name, the four official
// tables, migration rows 0..5, the existing `node dist/agent-migrate.js` one-shot
// vector and the two readiness routes. Anything missing, extra, reordered or
// different refuses, so an old #554/v7 artifact cannot pass as a #559 artifact.
export const AGENT_CHECKPOINTER_PROTOCOL = 'durable-checkpoint-v1';
export const AGENT_CHECKPOINTER_PACKAGE = '@langchain/langgraph-checkpoint-postgres';
export const AGENT_CHECKPOINTER_VERSION = '1.2.0';
export const AGENT_CHECKPOINTER_SCHEMA = 'agent_checkpoints';
export const AGENT_CHECKPOINTER_TABLES = Object.freeze([
  'checkpoint_migrations', 'checkpoints', 'checkpoint_blobs', 'checkpoint_writes']);
export const AGENT_CHECKPOINTER_MIGRATION_ROWS = Object.freeze([0, 1, 2, 3, 4, 5]);
// The existing migrate one-shot, not a parallel setup command. Its process owns
// the advisory lock, official setup() and verification (Agent contract v1).
export const AGENT_CHECKPOINTER_SETUP_ENTRYPOINT = Object.freeze(['node', 'dist/agent-migrate.js']);
export const AGENT_CHECKPOINTER_READINESS_ROUTES = Object.freeze(['/readyz', '/chat/readyz']);
export const AGENT_CHECKPOINTER_READINESS_CHECKS = Object.freeze([
  'drizzle-journal', 'checkpoint-migrations', 'checkpoint-tables']);
export const AGENT_CHECKPOINTER_READINESS_FAILURE_REASONS = Object.freeze([
  'checkpoint-schema-missing', 'checkpoint-schema-incomplete']);
// Confirmed by the Agent owner for #559: the one PostgreSQL session advisory lock
// that spans official setup() plus verification inside the agent-migrate one-shot.
export const AGENT_CHECKPOINTER_LOCK_KEY = 559005590001;
// The Agent owner's exact role declaration. It is deliberately honest: both task
// families share the single database-owner login, so `ddl`/`calls_setup` describe
// the task/code path and NOT PostgreSQL grants. User decision Option A (Beta
// deviation) approves that limitation and waives the contract's "runtime role
// DML-only tests" item; runtime is NOT DML-only at the PostgreSQL grant layer.
// `assertCheckpointDatabaseRoleSeparation` in checkpoint-memory.mjs records the
// waiver and refuses any other role claim (including a false DB-grant DML-only word).
export const AGENT_CHECKPOINTER_ROLES = Object.freeze({
  runtime: Object.freeze({
    login: 'anywear_agent', ddl: false, calls_setup: false,
    schema_privileges: 'single_database_owner_login_runtime_code_dml_only',
    note: 'existing single database-owner login shared with migrate; runtime ECS task family and code path perform only read-only/DML SQL and never call setup()/DDL',
  }),
  migrate: Object.freeze({
    login: 'anywear_agent', ddl: true, calls_setup: true,
    schema_privileges: 'single_database_owner_login',
    note: 'existing single database-owner login; only the agent-migrate one-shot task family performs DDL and calls official setup() once under the advisory lock',
  }),
});

/**
 * The user-approved Option A Beta waiver that makes the single database-owner
 * login declaration acceptable at all. This module is the shared sealed-artifact
 * validator, so the exact waiver is enforced here for every accepting path.
 */
export const AGENT_CHECKPOINTER_ROLE_SEPARATION_WAIVER = Object.freeze({
  decision: 'anywear-issue-559-option-a-beta-deviation',
  issue: 'anywear-ai/AnyWear#559',
  approved: true,
  waived_verification_item: 'runtime role DML-only tests',
  limitation: 'one database-owner login anywear_agent is shared by the runtime and agent-migrate task families; only separate ECS task roles and code paths split DDL/setup. Runtime is NOT DML-only at the PostgreSQL grant layer.',
});

export const AGENT_CHECKPOINTER_FIELDS = Object.freeze([
  'protocol', 'package', 'version', 'schema', 'tables', 'migration_rows',
  'setup_entrypoint', 'setup_lock', 'roles', 'readiness']);
const SETUP_LOCK_FIELDS = Object.freeze(['kind', 'key']);
const ROLE_FIELDS = Object.freeze(['login', 'ddl', 'calls_setup', 'schema_privileges', 'note']);
const READINESS_FIELDS = Object.freeze(['routes', 'checks', 'failure_reasons', 'fail_closed']);

const stringArray = (value, expected, label) => {
  if (!Array.isArray(value) || canonicalJson(value) !== canonicalJson([...expected])) {
    throw new Error(`Invalid agent checkpointer ${label}; expected ${canonicalJson([...expected])}`);
  }
  return value;
};
// The approved Option A Beta waiver permits exactly ONE role declaration: the
// honest shared single database-owner login. Every field (login, booleans,
// schema_privileges wording and note) is compared with the shipped exact object,
// so an alternate login, a false DB-grant "runtime DML-only" claim or any changed
// wording refuses in this shared validator and therefore in every accepting path
// that loads the sealed `agent-schema.json`.
const validateRole = (role, expected, label) => {
  exact(role, ROLE_FIELDS, `agent checkpointer ${label}`);
  if (role.login !== expected.login) {
    throw new Error(`Invalid agent checkpointer ${label}.login; the approved Option-A Beta waiver fixes the single database-owner login anywear_agent for runtime and migrate (no alternate or DB-grant DML-only runtime login)`);
  }
  if (role.ddl !== expected.ddl) throw new Error(`Invalid agent checkpointer ${label}.ddl`);
  if (role.calls_setup !== expected.calls_setup) throw new Error(`Invalid agent checkpointer ${label}.calls_setup`);
  if (role.schema_privileges !== expected.schema_privileges) {
    throw new Error(`Invalid agent checkpointer ${label}.schema_privileges; runtime is NOT DB-grant DML-only and only the approved Option-A wording ${expected.schema_privileges} is accepted`);
  }
  if (role.note !== expected.note) {
    throw new Error(`Invalid agent checkpointer ${label}.note; it does not match the approved Option-A honest role declaration`);
  }
  return role;
};

/**
 * Strictly validate the `checkpointer` member of `agent-schema.json`.
 *
 * The advisory-lock key, the protocol, package, version, schema, table set,
 * migration rows, setup vector, readiness routes and the approved Option-A
 * single-login role declaration are the reviewed contract and are compared
 * exactly. Anything missing, extra, reordered or different refuses, so this
 * shared validator enforces the role waiver wherever `agent-schema.json` is
 * accepted.
 */
export function validateAgentCheckpointerDeclaration(checkpointer) {
  exact(checkpointer, AGENT_CHECKPOINTER_FIELDS, 'agent checkpointer declaration');
  if (checkpointer.protocol !== AGENT_CHECKPOINTER_PROTOCOL) {
    throw new Error(`Unsupported agent checkpointer protocol ${String(checkpointer.protocol)}; expected ${AGENT_CHECKPOINTER_PROTOCOL}`);
  }
  if (checkpointer.package !== AGENT_CHECKPOINTER_PACKAGE || checkpointer.version !== AGENT_CHECKPOINTER_VERSION) {
    throw new Error(`Unsupported agent saver ${String(checkpointer.package)}@${String(checkpointer.version)}; expected ${AGENT_CHECKPOINTER_PACKAGE}@${AGENT_CHECKPOINTER_VERSION}`);
  }
  if (checkpointer.schema !== AGENT_CHECKPOINTER_SCHEMA) {
    throw new Error(`Unsupported agent checkpointer schema ${String(checkpointer.schema)}; expected ${AGENT_CHECKPOINTER_SCHEMA}`);
  }
  if (!Array.isArray(checkpointer.tables) || canonicalJson([...checkpointer.tables].sort())
    !== canonicalJson([...AGENT_CHECKPOINTER_TABLES].sort())) {
    throw new Error(`Invalid agent checkpointer tables; expected exactly ${AGENT_CHECKPOINTER_TABLES.join(', ')}`);
  }
  if (!Array.isArray(checkpointer.migration_rows)
    || canonicalJson(checkpointer.migration_rows) !== canonicalJson([...AGENT_CHECKPOINTER_MIGRATION_ROWS])) {
    throw new Error(`Invalid agent checkpointer migration_rows; expected exactly ${AGENT_CHECKPOINTER_MIGRATION_ROWS.join('..')}`);
  }
  stringArray(checkpointer.setup_entrypoint, AGENT_CHECKPOINTER_SETUP_ENTRYPOINT, 'setup_entrypoint');
  exact(checkpointer.setup_lock, SETUP_LOCK_FIELDS, 'agent checkpointer setup_lock');
  if (checkpointer.setup_lock.kind !== 'pg_advisory_lock') {
    throw new Error(`Invalid agent checkpointer setup_lock kind ${String(checkpointer.setup_lock.kind)}; expected pg_advisory_lock`);
  }
  // PostgreSQL advisory lock keys are signed 64-bit integers; the declaration is
  // an exact JSON safe integer. The confirmed integer is pinned so a drifted lock
  // key refuses instead of running under an unreviewed serialization.
  integer(checkpointer.setup_lock.key, 'agent checkpointer setup_lock key', 1);
  if (checkpointer.setup_lock.key > 2 ** 53 - 1) throw new Error('Invalid agent checkpointer setup_lock key');
  if (checkpointer.setup_lock.key !== AGENT_CHECKPOINTER_LOCK_KEY) {
    throw new Error(`Invalid agent checkpointer setup_lock key ${checkpointer.setup_lock.key}; expected ${AGENT_CHECKPOINTER_LOCK_KEY}`);
  }
  exact(checkpointer.roles, ['runtime', 'migrate'], 'agent checkpointer roles');
  validateRole(checkpointer.roles.runtime, AGENT_CHECKPOINTER_ROLES.runtime, 'roles.runtime');
  validateRole(checkpointer.roles.migrate, AGENT_CHECKPOINTER_ROLES.migrate, 'roles.migrate');
  exact(checkpointer.readiness, READINESS_FIELDS, 'agent checkpointer readiness');
  stringArray(checkpointer.readiness.routes, AGENT_CHECKPOINTER_READINESS_ROUTES, 'readiness.routes');
  stringArray(checkpointer.readiness.checks, AGENT_CHECKPOINTER_READINESS_CHECKS, 'readiness.checks');
  stringArray(checkpointer.readiness.failure_reasons, AGENT_CHECKPOINTER_READINESS_FAILURE_REASONS,
    'readiness.failure_reasons');
  if (checkpointer.readiness.fail_closed !== true) {
    throw new Error('Invalid agent checkpointer readiness.fail_closed; the declaration must state true');
  }
  return checkpointer;
}

export function checkpointDeclarationSummary(checkpointer) {
  validateAgentCheckpointerDeclaration(checkpointer);
  return {
    protocol: checkpointer.protocol,
    package: checkpointer.package,
    version: checkpointer.version,
    schema: checkpointer.schema,
    tables: [...checkpointer.tables],
    migration_rows: [...checkpointer.migration_rows],
    setup_entrypoint: [...checkpointer.setup_entrypoint],
    setup_lock: { kind: checkpointer.setup_lock.kind, key: checkpointer.setup_lock.key },
    roles: { ...checkpointer.roles },
    readiness: {
      routes: [...checkpointer.readiness.routes],
      checks: [...checkpointer.readiness.checks],
      failure_reasons: [...checkpointer.readiness.failure_reasons],
      fail_closed: true,
    },
  };
}
