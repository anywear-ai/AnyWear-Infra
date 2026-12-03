// Shared helpers for the contract tests.
import { createHash } from 'node:crypto';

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
