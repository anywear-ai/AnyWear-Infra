import {
  AGENT_CHECKPOINTER_LOCK_KEY, AGENT_CHECKPOINTER_MIGRATION_ROWS, AGENT_CHECKPOINTER_PACKAGE,
  AGENT_CHECKPOINTER_PROTOCOL, AGENT_CHECKPOINTER_READINESS_CHECKS,
  AGENT_CHECKPOINTER_READINESS_FAILURE_REASONS, AGENT_CHECKPOINTER_READINESS_ROUTES,
  AGENT_CHECKPOINTER_ROLES, AGENT_CHECKPOINTER_SCHEMA, AGENT_CHECKPOINTER_SETUP_ENTRYPOINT,
  AGENT_CHECKPOINTER_TABLES, AGENT_CHECKPOINTER_VERSION,
} from '../../scripts/lib/agent-checkpointer-declaration.mjs';

/**
 * The exact `checkpointer` member the Agent ships in the sealed `agent-schema.json`
 * (#559). Tests clone it and mutate one field to prove the strict validator.
 */
export function agentCheckpointer(overrides = {}) {
  return {
    protocol: AGENT_CHECKPOINTER_PROTOCOL,
    package: AGENT_CHECKPOINTER_PACKAGE,
    version: AGENT_CHECKPOINTER_VERSION,
    schema: AGENT_CHECKPOINTER_SCHEMA,
    tables: [...AGENT_CHECKPOINTER_TABLES],
    migration_rows: [...AGENT_CHECKPOINTER_MIGRATION_ROWS],
    setup_entrypoint: [...AGENT_CHECKPOINTER_SETUP_ENTRYPOINT],
    setup_lock: { kind: 'pg_advisory_lock', key: AGENT_CHECKPOINTER_LOCK_KEY },
    roles: structuredClone(AGENT_CHECKPOINTER_ROLES),
    readiness: {
      routes: [...AGENT_CHECKPOINTER_READINESS_ROUTES],
      checks: [...AGENT_CHECKPOINTER_READINESS_CHECKS],
      failure_reasons: [...AGENT_CHECKPOINTER_READINESS_FAILURE_REASONS],
      fail_closed: true,
    },
    ...overrides,
  };
}