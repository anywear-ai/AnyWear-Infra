import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseJson, sha256, exact, matches, integer, HASH } from './json-contract.mjs';

// The consumer side of the sealed schema release assets.
//
// AnyWear-Service publishes `service-schema.json` (#194); AnyWear-Agent publishes
// `agent-schema.json` with exactly the same members (Issue #415). Each states the
// database schema the image can run against: the ordered Drizzle journal, the
// image's current and minimum application schema version and the migration
// boundary that applies to the minimum. Infra reads them here, before any AWS call,
// with the same strictness as the publisher: exact members, one known version, a
// journalled and internally aligned migration list. Anything else refuses; the
// loader never guesses a shape.
//
// Only the record type and the asset name differ between the two, so the rules are
// one function and the two exported validators differ by that identity alone.
export const SCHEMA_ASSET_NAME = 'service-schema.json';
export const SCHEMA_ASSET_RECORD_TYPE = 'anywear_service_schema';
export const AGENT_SCHEMA_ASSET_NAME = 'agent-schema.json';
export const AGENT_SCHEMA_ASSET_RECORD_TYPE = 'anywear_agent_schema';
export const SCHEMA_ASSET_SCHEMA_VERSION = 1;
export const SCHEMA_JOURNAL_VERSION = '7';
export const SCHEMA_JOURNAL_DIALECT = 'postgresql';
// The deployment-path read is bounded to the same 256 rows the live read uses.
export const SCHEMA_MAX_MIGRATIONS = 256;
export const SCHEMA_MIGRATION_TAG = /^\d{4}_[a-z0-9_]+$/;
// Issue #554: the delivered schema-35 release added this one Drizzle migration.
// The approved recovery removes its applied row/table/columns and returns the
// Service to schema 34/journal 41. A schema asset that still carries this
// migration (or its exact SQL hash under another name) is quarantined: loading
// it for a deploy or migrate operation refuses before any credential is
// requested, so the automatic repair paths cannot re-apply 0041 against the
// recovered baseline. The immutable schema-35 artifacts stay evidence and are
// never edited; this is a reader-side refusal only.
export const QUARANTINED_SERVICE_SCHEMA_MIGRATIONS = Object.freeze([
  Object.freeze({
    id: '0041_service_actions',
    sha256: 'bdc11b106d3bf3b09e0ecce32d4c4f3d984a30c7eadcc31a1789f8a75cb48765',
  }),
]);
// The one Service schema boundary the manual `reverse-0041` operation accepts:
// the no-DDL candidate with constants 34/34, the whole 41-entry journal and the
// 0040 baseline tail. It never accepts the delivered 35/42 artifact.
export const REVERSE_0041_CANDIDATE_SCHEMA = Object.freeze({
  current_version: 34,
  minimum_version: 34,
  minimum_migration_count: 41,
  journal_length: 41,
  last_migration_id: '0040_weather_snapshot_cache_leases',
});

const SCHEMA_ASSET_FIELDS = Object.freeze(['schema_version', 'record_type', 'current_version',
  'minimum_version', 'minimum_migration_count', 'journal', 'migrations']);
const SCHEMA_JOURNAL_FIELDS = Object.freeze(['version', 'dialect', 'entries']);
const SCHEMA_JOURNAL_ENTRY_FIELDS = Object.freeze(['idx', 'version', 'when', 'tag', 'breakpoints']);
const SCHEMA_MIGRATION_FIELDS = Object.freeze(['id', 'idx', 'created_at', 'sha256']);

const SERVICE_SCHEMA_IDENTITY = Object.freeze({
  assetName: SCHEMA_ASSET_NAME, recordType: SCHEMA_ASSET_RECORD_TYPE, owner: 'service',
});
const AGENT_SCHEMA_IDENTITY = Object.freeze({
  assetName: AGENT_SCHEMA_ASSET_NAME, recordType: AGENT_SCHEMA_ASSET_RECORD_TYPE, owner: 'agent',
});

/**
 * Strictly validate one schema asset and return it unchanged.
 *
 * The rules are the publication rules: an unknown `schema_version` or
 * `record_type` refuses rather than being guessed, every version/count is a
 * positive safe integer, `minimum_version <= current_version`, the minimum
 * migration count is inside the journal and equal versions require the whole
 * journal, the journal is Drizzle v7/PostgreSQL, each migration aligns with its
 * journal entry (`id`/`tag`, `idx`, `created_at`/`when`, SQL `sha256`),
 * `idx` is contiguous, `created_at` strictly increases, tags are unique and
 * match `NNNN_[a-z0-9_]+`, and the journal holds at most 256 migrations.
 */
function validateSchemaAssetIdentity(asset, identity) {
  const { assetName, recordType, owner } = identity;
  const Owner = owner === 'service' ? 'Service' : 'Agent';
  exact(asset, SCHEMA_ASSET_FIELDS, `${owner} schema asset`);
  if (asset.schema_version !== SCHEMA_ASSET_SCHEMA_VERSION
    || asset.record_type !== recordType) {
    throw new Error(`Unknown ${assetName} schema; an unknown asset version is never guessed`);
  }
  const currentVersion = integer(asset.current_version, `${owner} schema current version`);
  const minimumVersion = integer(asset.minimum_version, `${owner} schema minimum version`);
  if (minimumVersion > currentVersion) throw new Error(`Invalid ${owner} schema version range`);
  exact(asset.journal, SCHEMA_JOURNAL_FIELDS, `${owner} schema journal`);
  if (asset.journal.version !== SCHEMA_JOURNAL_VERSION
    || asset.journal.dialect !== SCHEMA_JOURNAL_DIALECT) throw new Error(`Invalid ${owner} schema journal identity`);
  if (!Array.isArray(asset.journal.entries) || !Array.isArray(asset.migrations)) {
    throw new Error(`Invalid ${owner} schema journal entries`);
  }
  if (asset.migrations.length === 0 || asset.journal.entries.length !== asset.migrations.length) {
    throw new Error(`${Owner} schema journal and migrations differ in length`);
  }
  if (asset.migrations.length > SCHEMA_MAX_MIGRATIONS) {
    throw new Error(`${Owner} schema journal exceeds ${SCHEMA_MAX_MIGRATIONS} migrations`);
  }
  const minimumMigrationCount = integer(asset.minimum_migration_count, `${owner} schema minimum migration count`);
  if (minimumMigrationCount > asset.migrations.length) {
    throw new Error(`${Owner} schema minimum migration count exceeds the journal`);
  }
  // Equal versions mean the minimum is the current image: every migration the
  // release applies is inside its own minimum, so the whole journal is required.
  if (currentVersion === minimumVersion && minimumMigrationCount !== asset.migrations.length) {
    throw new Error(`Equal ${owner} schema versions must require the whole journal`);
  }
  const tags = new Set();
  let prior;
  for (const [index, entry] of asset.journal.entries.entries()) {
    exact(entry, SCHEMA_JOURNAL_ENTRY_FIELDS, `${owner} schema journal entry ${index}`);
    if (entry.idx !== index) throw new Error(`${Owner} schema journal idx is not contiguous`);
    if (entry.version !== SCHEMA_JOURNAL_VERSION) throw new Error(`Invalid ${owner} schema journal entry version`);
    if (typeof entry.breakpoints !== 'boolean') throw new Error(`Invalid ${owner} schema journal breakpoints`);
    integer(entry.when, `${owner} schema migration time`);
    matches(entry.tag, SCHEMA_MIGRATION_TAG, `${owner} schema migration tag`);
    if (tags.has(entry.tag)) throw new Error(`Duplicate ${owner} schema migration tag ${entry.tag}`);
    if (prior !== undefined && !(prior < entry.when)) {
      throw new Error(`${Owner} schema migration times are not strictly increasing`);
    }
    tags.add(entry.tag);
    prior = entry.when;
    const migration = exact(asset.migrations[index], SCHEMA_MIGRATION_FIELDS, `${owner} schema migration ${index}`);
    if (migration.id !== entry.tag || migration.idx !== index || migration.created_at !== entry.when) {
      throw new Error(`${Owner} schema migration does not align with its journal entry`);
    }
    matches(migration.sha256, HASH, `${owner} schema migration SQL hash`);
  }
  if (owner === 'service') {
    for (const migration of asset.migrations) {
      const quarantined = QUARANTINED_SERVICE_SCHEMA_MIGRATIONS.find(candidate =>
        candidate.id === migration.id || candidate.sha256 === migration.sha256);
      if (quarantined) {
        throw new Error(`Service schema migration ${quarantined.id} is quarantined after reverse-0041: `
          + 'only a schema-34/journal-41 no-DDL Service release may be deployed or migrated');
      }
    }
  }
  return asset;
}

/** Strictly validate one `service-schema.json` asset and return it unchanged. */
export function validateSchemaAsset(asset) {
  return validateSchemaAssetIdentity(asset, SERVICE_SCHEMA_IDENTITY);
}

/** Strictly validate one `agent-schema.json` asset and return it unchanged. */
export function validateAgentSchemaAsset(asset) {
  return validateSchemaAssetIdentity(asset, AGENT_SCHEMA_IDENTITY);
}

/**
 * Validate the one Service schema boundary `reverse-0041` may run.
 *
 * It must be the sealed no-DDL candidate: current and minimum version 34, the
 * whole 41-entry journal present as the minimum, and the baseline tail
 * `0040_weather_snapshot_cache_leases`. The generic validator has already
 * quarantined any asset that carries the retired 0041 migration, and the strict
 * equality below prevents a narrower/older or different-tail artifact from
 * being called the recovery candidate.
 */
export function validateReverse0041CandidateSchemaAsset(asset) {
  validateSchemaAsset(asset);
  const expected = REVERSE_0041_CANDIDATE_SCHEMA;
  const tail = asset.migrations[asset.migrations.length - 1];
  if (asset.current_version !== expected.current_version
    || asset.minimum_version !== expected.minimum_version
    || asset.minimum_migration_count !== expected.minimum_migration_count
    || asset.migrations.length !== expected.journal_length
    || asset.journal.entries.length !== expected.journal_length
    || tail?.id !== expected.last_migration_id) {
    throw new Error('reverse-0041 requires the sealed schema-34/journal-41 no-DDL Service candidate '
      + `ending at ${expected.last_migration_id}; observed current ${asset.current_version}, `
      + `minimum ${asset.minimum_version}, minimum migration count ${asset.minimum_migration_count}, `
      + `journal length ${asset.migrations.length}, tail ${tail?.id ?? 'missing'}`);
  }
  return asset;
}

/**
 * The v6 record's `asset` member: the travelled digest and the four numbers the
 * comparison uses. `journalLength` is the release's own migration count.
 */
export function schemaAssetSummary(asset, sha256Hex) {
  validateSchemaAsset(asset);
  return {
    sha256: matches(sha256Hex, HASH, 'service schema asset digest'),
    current_version: asset.current_version,
    minimum_version: asset.minimum_version,
    minimum_migration_count: asset.minimum_migration_count,
    journal_length: asset.migrations.length,
  };
}

/** The agent asset's summary: the same four numbers under the agent vocabulary. */
export function agentSchemaAssetSummary(asset, sha256Hex) {
  validateAgentSchemaAsset(asset);
  return {
    sha256: matches(sha256Hex, HASH, 'agent schema asset digest'),
    current_version: asset.current_version,
    minimum_version: asset.minimum_version,
    minimum_migration_count: asset.minimum_migration_count,
    journal_length: asset.migrations.length,
  };
}

/** The published `sha256:<hex>` digest form the release digest set carries. */
export function assetDigest(bytes) {
  return `sha256:${sha256(bytes)}`;
}

async function loadSchemaAssetNamed(directory, assetName, validator) {
  const file = path.join(directory, assetName);
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`The travelled ${assetName} is missing from ${directory}`);
    throw error;
  }
  if (!bytes.length) throw new Error(`The travelled ${assetName} is empty`);
  // `parseJson` rejects duplicate JSON keys, and the strict validator above
  // refuses any member, number or relation the publication contract does not state.
  const asset = validator(parseJson(bytes));
  return { asset, bytes, sha256: sha256(bytes) };
}

/**
 * Read and strictly validate `<directory>/service-schema.json`.
 *
 * Returns the validated asset, the travelled bytes and their bare 64-hex digest.
 * A missing or empty file refuses before any AWS call.
 */
export async function loadSchemaAsset(directory) {
  return loadSchemaAssetNamed(directory, SCHEMA_ASSET_NAME, validateSchemaAsset);
}

/** Read and strictly validate `<directory>/agent-schema.json`. */
export async function loadAgentSchemaAsset(directory) {
  return loadSchemaAssetNamed(directory, AGENT_SCHEMA_ASSET_NAME, validateAgentSchemaAsset);
}
