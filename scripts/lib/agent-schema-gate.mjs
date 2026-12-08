import { matches, HASH } from './json-contract.mjs';
import {
  AGENT_SCHEMA_ASSET_NAME,
  agentSchemaAssetSummary,
  loadAgentSchemaAsset,
  validateAgentSchemaAsset,
} from './schema-asset.mjs';
import { AGENT_SELECTED_DIRECTORY } from './agent-release.mjs';
import {
  SchemaBoundaryError,
  SCHEMA_READER_CONFIGURATION_INVALID_EXIT,
  SCHEMA_READER_EXITS,
  SCHEMA_VERIFY_CONNECT_TIMEOUT_EXIT,
  readAppliedSchemaLog,
  schemaBoundaryPrefixHash,
  validateAppliedSchemaRecord,
} from './schema-gate.mjs';

// The agent's pre-mutation schema admission gate (Issue #415).
//
// The agent's migration runs *inside* `deploy-agent`, after the gate, so the first
// ever deployment meets a database that does not exist yet. The admission
// predicate is therefore deliberately not the Service gate's: a missing database
// or a missing applied-journal table is **zero applied** and admitted, and an
// existing journal must be a prefix of the release journal — same length bound,
// and equal `created_at`/`sha256` at every shared index. A live journal longer
// than the release refuses as `applied-beyond-release`, a differing shared index
// refuses as `journal-entry-differs`, and nothing else does.
//
// It deliberately does **not** copy Service's `checked_entries >=
// minimum_migration_count` rule: that rule rejects an empty database, and because
// the migration runs after the gate, the first `deploy-agent` would fail forever.
// The asset validator, the applied-journal record shape, the bounded log read and
// `schemaBoundaryPrefixHash` are the Service gate's; only the predicate is new.
export const AGENT_SCHEMA_BOUNDARY_EVENT = 'agent-schema-boundary';
export const AGENT_SCHEMA_VERIFY_FAMILY = 'beta-anywear-agent-verify';
export const AGENT_SCHEMA_VERIFY_COMMAND = Object.freeze(['node', 'dist/agent-verify.js', 'schema-journal']);
export const AGENT_SCHEMA_READER_SOURCE = 'agent-release';

const violation = (reason, expected, observed) => ({ reason, expected, observed });
const describeViolations = (violations) => violations
  .map((entry) => `${entry.reason}: expected ${entry.expected}; observed ${entry.observed}`).join('; ');

/**
 * The one agent admission predicate.
 *
 * Returns `{ boundary, violations }`: every violation with both sides present, and
 * the admitted comparison body only when there are none. `journal_table_present:
 * false` is zero applied, which is the fresh-database case the first deployment
 * must pass.
 */
export function compareAgentSchemaBoundary({ asset, applied, reader, assetSha256 }) {
  validateAppliedSchemaRecord(applied);
  const migrations = asset.migrations;
  const rows = applied.journal_table_present ? applied.applied : [];
  const appliedCount = rows.length;
  const releaseCount = migrations.length;
  const violations = [];
  for (let index = 0; index < Math.min(appliedCount, releaseCount); index++) {
    const migration = migrations[index];
    const row = rows[index];
    if (row?.hash !== migration.sha256 || row?.created_at !== migration.created_at) {
      violations.push(violation('journal-entry-differs',
        `release ${migration.id} created_at ${migration.created_at} sha256 ${migration.sha256}`,
        `database ${row?.tag ?? row?.id ?? 'missing'} created_at ${row?.created_at ?? 'absent'} hash ${row?.hash ?? 'absent'}`));
    }
  }
  if (appliedCount > releaseCount) {
    const last = migrations[releaseCount - 1];
    const extra = rows[releaseCount];
    violations.push(violation('applied-beyond-release',
      `release journal ends at ${last.id} created_at ${last.created_at} sha256 ${last.sha256}`,
      `database row ${extra?.id ?? 'absent'} at index ${releaseCount} ${extra?.tag ?? 'untagged'} created_at ${extra?.created_at ?? 'absent'} hash ${extra?.hash ?? 'absent'}`));
  }
  if (violations.length) return { boundary: null, violations };
  const boundary = {
    result: 'compatible',
    asset: agentSchemaAssetSummary(asset, assetSha256),
    applied: { schema_version: applied.applied_schema_version, journal_length: appliedCount, journal_table_present: applied.journal_table_present },
    comparison: {
      checked_entries: appliedCount,
      prefix_sha256: schemaBoundaryPrefixHash(rows.map((row) => ({ created_at: row.created_at, sha256: row.hash }))),
      pending_migrations: releaseCount - appliedCount,
    },
    reader: { source: reader.source, service_sha: reader.service_sha, image_digest: reader.image_digest },
  };
  return { boundary, violations: [] };
}

function refuseProbeExit(launched, readers) {
  const { reader } = launched;
  if (reader.exit_code === SCHEMA_VERIFY_CONNECT_TIMEOUT_EXIT) {
    throw new SchemaBoundaryError('reader-connect-timeout',
      `the agent verify task exited ${SCHEMA_VERIFY_CONNECT_TIMEOUT_EXIT} on the schema-journal connect timeout: `
      + 'the database did not answer in time. Dispatch the run again; nothing was changed',
      [violation('reader-connect-timeout', 'exit code 0 with one anywear_applied_schema record',
        `exit code ${SCHEMA_VERIFY_CONNECT_TIMEOUT_EXIT}`)],
      { reader, readers, applied_rows: [] });
  }
  const mapped = SCHEMA_READER_EXITS.find((entry) => entry.exit === reader.exit_code);
  const detail = mapped && mapped.exit >= SCHEMA_READER_CONFIGURATION_INVALID_EXIT
    ? `the agent verify task exited ${mapped.exit}: ${mapped.part}. Operator action: ${mapped.action}; nothing was changed`
    : `the agent verify task exited ${reader.exit_code}: ${mapped ? mapped.part : 'the gate recognises no class for it'}; open the task stream; nothing was changed`;
  throw new SchemaBoundaryError(mapped?.reason ?? 'reader-failed', detail,
    [violation(mapped?.reason ?? 'reader-failed', 'exit code 0 with one anywear_applied_schema record',
      `exit code ${reader.exit_code}`)],
    { reader, readers, applied_rows: [] });
}

/**
 * Run the agent schema admission gate.
 *
 * 1. Load and strictly validate the travelled `agent-schema.json` before any AWS
 *    call.
 * 2. Run exactly one read-only `schema-journal` probe under the agent verify task
 *    role and read its applied-journal record back from the authenticated stopped
 *    task's stream.
 * 3. Compare with the prefix predicate, push exactly one `agent-schema-boundary`
 *    line, and return the admitted body or throw the named refusal.
 */
export async function runAgentSchemaGate({ io, release, directory = AGENT_SELECTED_DIRECTORY,
  loadAsset = loadAgentSchemaAsset,
  probe = async (target, revision) => target.oneShotProbe('agent-verify', revision, 'schema-journal'),
  readLog = readAppliedSchemaLog,
  compare = compareAgentSchemaBoundary,
  assetValidator = validateAgentSchemaAsset }) {
  let loaded;
  let assetSha256 = 'unavailable';
  try {
    loaded = await loadAsset(directory);
    assetSha256 = matches(loaded?.sha256, HASH, 'travelled agent schema asset digest');
    assetValidator(loaded.asset);
  } catch (error) {
    const detail = String(error?.message ?? error).slice(0, 500);
    throw new SchemaBoundaryError('asset-invalid',
      `${AGENT_SCHEMA_ASSET_NAME} was refused before any AWS call: ${detail}`,
      [violation('asset-invalid', 'a strictly valid travelled agent-schema.json (schema_version 1, record_type anywear_agent_schema)', detail)],
      { reader: null, readers: [], applied_rows: [] });
  }
  if (typeof io?.oneShotProbe !== 'function') {
    throw new SchemaBoundaryError('reader-unavailable', 'the operation has no one-shot probe',
      [violation('reader-unavailable', 'one bounded agent schema-journal probe', 'io.oneShotProbe is unavailable')],
      { reader: null, readers: [], applied_rows: [] });
  }
  const identity = {
    source: AGENT_SCHEMA_READER_SOURCE, service_sha: release.agentCommit, image_digest: release.imageDigest };
  if (!/^[a-f0-9]{40}$/.test(identity.service_sha) || !/^sha256:[a-f0-9]{64}$/.test(identity.image_digest)) {
    throw new SchemaBoundaryError('reader-unavailable', 'the agent release identity is unreadable',
      [violation('reader-unavailable', 'an agent commit and image digest',
        `commit ${identity.service_sha ?? 'absent'} digest ${identity.image_digest ?? 'absent'}`)],
      { reader: null, readers: [], applied_rows: [] });
  }
  let result;
  try {
    result = await probe(io, { commit: identity.service_sha, digest: identity.image_digest });
  } catch (error) {
    if (error instanceof SchemaBoundaryError) throw error;
    throw new SchemaBoundaryError('reader-failed',
      `the agent verify task could not be launched: ${error?.message ?? error}`,
      [violation('reader-failed', 'one stopped agent verify task with an exit code', String(error?.message ?? error).slice(0, 300))],
      { reader: identity, readers: [], applied_rows: [] });
  }
  const container = result?.task?.containers?.find((item) => item.name === 'OneShot');
  const exitCode = container?.exitCode;
  const reader = {
    ...identity,
    task_arn: typeof result?.task?.taskArn === 'string' ? result.task.taskArn : 'unavailable',
    task_definition_arn: typeof result?.definition?.taskDefinitionArn === 'string'
      ? result.definition.taskDefinitionArn : 'unavailable',
    exit_code: Number.isSafeInteger(exitCode) ? exitCode : 'unavailable',
  };
  if (!Number.isSafeInteger(exitCode) || reader.task_arn === 'unavailable' || reader.task_definition_arn === 'unavailable') {
    throw new SchemaBoundaryError('reader-failed', 'the agent verify task returned no readable task identity',
      [violation('reader-failed', 'one stopped agent verify task with an exit code and identity', 'no readable task result')],
      { reader, readers: [reader], applied_rows: [] });
  }
  if (container.imageDigest !== identity.image_digest) {
    throw new SchemaBoundaryError('reader-failed', 'the agent verify task image digest differs from the requested revision',
      [violation('reader-failed', `image digest ${identity.image_digest}`, `image digest ${container.imageDigest ?? 'absent'}`)],
      { reader, readers: [reader], applied_rows: [] });
  }
  if (exitCode !== 0) refuseProbeExit({ reader }, [reader]);
  let applied;
  try {
    applied = await readLog(io, result.task, result.definition, {
      family: AGENT_SCHEMA_VERIFY_FAMILY, command: AGENT_SCHEMA_VERIFY_COMMAND });
  } catch (error) {
    if (error instanceof SchemaBoundaryError) throw error;
    throw new SchemaBoundaryError('reader-evidence-unavailable',
      `the agent log evidence is unusable: ${error?.message ?? error}`,
      [violation('reader-evidence-unavailable',
        'one complete anywear_applied_schema scan repeated by a second complete scan',
        String(error?.message ?? error).slice(0, 300))],
      { reader, readers: [reader], applied_rows: [] });
  }
  if (applied === null) {
    throw new SchemaBoundaryError('reader-evidence-unavailable',
      'the agent verify task exited 0 but printed no anywear_applied_schema record',
      [violation('reader-evidence-unavailable', 'one anywear_applied_schema record',
        'the stopped agent verify task printed none')],
      { reader, readers: [reader], applied_rows: [] });
  }
  const compared = compare({ asset: loaded.asset, applied, reader, assetSha256 });
  if (compared.violations.length) {
    const reason = compared.violations[0].reason;
    throw new SchemaBoundaryError(reason, describeViolations(compared.violations), compared.violations,
      { reader, readers: [reader], applied_rows: applied.applied });
  }
  process.stdout.write(`${JSON.stringify({ gate: AGENT_SCHEMA_BOUNDARY_EVENT, result: 'compatible',
    release: { tag: release.releaseTag, agent_commit: release.agentCommit },
    asset: { sha256: assetSha256 }, applied: compared.boundary.applied,
    comparison: compared.boundary.comparison, reader })}\n`);
  return compared.boundary;
}
