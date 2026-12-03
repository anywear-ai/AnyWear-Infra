// Generator for the committed contract-surface fixture.
//
// `test/fixtures/contracts-surface.json` records the value surface this repository
// ships from `lib/contracts.mjs` and `lib/contracts.d.mts`: the export names, the
// parameter counts, the bake constants and the canonical value hashes. Every member
// is measured from the shipped module. Run this generator after an intentional
// contract change and review the fixture delta:
//
//   node test/support/contracts-identity.mjs
//
// The canonical serialisation is object keys sorted, scalars through
// `JSON.stringify`, arrays in order.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CONTRACTS_MODULE = new URL('../../lib/contracts.mjs', import.meta.url);
export const CONTRACTS_DECLARATIONS = new URL('../../lib/contracts.d.mts', import.meta.url);
export const SURFACE_FIXTURE = new URL('../fixtures/contracts-surface.json', import.meta.url);

// The record/gate surface retired before the package itself: the seven names the
// retired package's surface test proved absent must stay absent.
export const ABSENT_NAMES = Object.freeze([
  'DEPLOYMENT_RECORD_MEMBERS',
  'SERVICE_DEPLOYMENT_RECORD_SCHEMA',
  'validateServiceDeploymentRecord',
  'validateDeploymentGate',
  'validateSchemaBoundary',
  'schemaBoundaryPrefixHash',
  'DEPLOYMENT_GATE_FIELDS',
]);

/** RFC 8785-style canonical JSON: sorted keys, `JSON.stringify` scalars, ordered arrays. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every value export with its kind and, for a constant, its canonical value. */
export function exportSurface(contracts) {
  return Object.keys(contracts).sort().map((name) => {
    const value = contracts[name];
    const kind = typeof value === 'function' ? 'function' : 'constant';
    return { name, kind, value: kind === 'function' ? null : value };
  });
}

/** The measured members of the fixture, recomputed from the shipped module. */
export function measure(contracts) {
  const names = Object.keys(contracts).sort();
  const constants = names.filter(name => typeof contracts[name] !== 'function');
  const functions = names.filter(name => typeof contracts[name] === 'function');
  return {
    export_names: names,
    constant_names: constants,
    function_names: functions,
    canonical_export_sha256: sha256(canonical(exportSurface(contracts))),
    counts: {
      parameters: contracts.STAGE_CONTRACT_PARAMETERS.length,
      conditional_parameters: contracts.STAGE_CONTRACT_CONDITIONAL_PARAMETERS.length,
      read_parameters: contracts.STAGE_CONTRACT_READ_PARAMETERS.length,
    },
    bake: {
      duration_seconds: contracts.DEPLOYMENT_GATE_DURATION_SECONDS,
      probe_interval_seconds: contracts.DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS,
      max_probes: contracts.DEPLOYMENT_GATE_MAX_PROBES,
      request_floor: contracts.DEPLOYMENT_GATE_REQUEST_FLOOR,
    },
    service_runtime_stack_sha256: sha256(canonical(contracts.SERVICE_RUNTIME_STACK)),
    thresholds_sha256: sha256(canonical(contracts.DEPLOYMENT_GATE_THRESHOLDS)),
  };
}

export function readFixture() {
  return JSON.parse(readFileSync(SURFACE_FIXTURE, 'utf8'));
}

/** Recompute the measured members from the shipped module. */
export function buildFixture(contracts) {
  return { ...measure(contracts), absent_names: [...ABSENT_NAMES] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fixture = buildFixture(await import(CONTRACTS_MODULE.href));
  writeFileSync(SURFACE_FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${fileURLToPath(SURFACE_FIXTURE)}`);
}
