import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  AUDIT_LEVEL,
  auditCommand,
  evaluateAuditReport,
  formatAuditVerdict,
} from '../../scripts/lib/audit-advisories.mjs';

// Issue #386: the production audit's severity threshold. The decision is a pure
// function over npm's parsed report, so every severity and every fail-closed edge
// is proven here without spawning npm. CI's production tree carries only the
// `low` GHSA-3924-r96c-gp9w advisory, which is why the `high` and `critical`
// failing path must be proven from fixtures rather than from a live run.
//
// The production entry still calls `process.exit(1)` whenever the evaluator's
// failing list is non-empty; `npm run check` runs this file through
// `test:contracts`.

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const ENTRY = 'scripts/audit-production.mjs';
const MODULE = 'scripts/lib/audit-advisories.mjs';
const GHSA_3924 = 'GHSA-3924-r96c-gp9w';
const GHSA_LOW = 'GHSA-1111-2222-3333';
const GHSA_HIGH = 'GHSA-4444-5555-6666';
const HEADER = 'Production dependency audit (--audit-level high):';
const FAILING_HEADER = 'Unapproved production dependency advisories:';

// npm 11's advisory object shape, reduced to the fields the decision reads.
const advisoryObject = (severity, advisoryId) => ({
  source: 1251593,
  name: 'minimatch',
  dependency: 'minimatch',
  title: 'minimatch: Proto Key Bypasses Cache-Key Weighting in minimatch\'s Shared Matcher Cache',
  url: `https://github.com/advisories/${advisoryId}`,
  ...(severity === undefined ? {} : { severity }),
  range: '>=11.0.6 <=11.0.9',
});

const vulnerability = (severity, via) => ({ severity, via });
const reportOf = (vulnerabilities) => ({ vulnerabilities });

const decide = (vulnerabilities) => {
  const decision = evaluateAuditReport(reportOf(vulnerabilities));
  return { ...decision, lines: formatAuditVerdict(decision) };
};

const finding = (packageName, advisoryId, severity) => ({ package: packageName, advisoryId, severity });

test('both platform argument vectors carry the high threshold', () => {
  const windows = auditCommand({ platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.deepEqual(windows, {
    command: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', 'npm audit --omit=dev --audit-level high --json'],
  });
  assert.equal(windows.args.length, 4, 'cmd /d /s /c must receive npm\'s command line as one string');

  const linux = auditCommand({ platform: 'linux', comSpec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.deepEqual(linux, {
    command: 'npm',
    args: ['audit', '--omit=dev', '--audit-level', 'high', '--json'],
  });
  assert.equal(AUDIT_LEVEL, 'high');
});

test('no script still asks npm for the old threshold', () => {
  const scripts = path.join(repositoryRoot, 'scripts');
  const files = readdirSync(scripts, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name));
  assert.ok(files.length > 0, 'scripts/ must hold the audit entry and its module');
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /--audit-level low/,
      `${path.relative(repositoryRoot, file)} still carries the old threshold`);
  }
});

test('an info advisory is reported with its severity and does not fail', () => {
  const { findings, failing, lines } = decide({
    minimatch: vulnerability('info', [advisoryObject('info', GHSA_3924)]),
  });
  assert.deepEqual(failing, []);
  assert.deepEqual(findings, [finding('minimatch', GHSA_3924, 'info')]);
  assert.deepEqual(lines.report, [HEADER, `- minimatch: ${GHSA_3924} (info)`]);
  assert.deepEqual(lines.failure, []);
});

test('a low advisory is reported with its severity and does not fail', () => {
  const { findings, failing, lines } = decide({
    minimatch: vulnerability('low', [advisoryObject('low', GHSA_3924)]),
  });
  assert.deepEqual(failing, []);
  assert.deepEqual(findings, [finding('minimatch', GHSA_3924, 'low')]);
  assert.deepEqual(lines.report, [HEADER, `- minimatch: ${GHSA_3924} (low)`]);
  assert.deepEqual(lines.failure, []);
});

test('a moderate advisory is reported with its severity and does not fail', () => {
  const { findings, failing, lines } = decide({
    minimatch: vulnerability('moderate', [advisoryObject('moderate', GHSA_3924)]),
  });
  assert.deepEqual(failing, []);
  assert.deepEqual(findings, [finding('minimatch', GHSA_3924, 'moderate')]);
  assert.deepEqual(lines.report, [HEADER, `- minimatch: ${GHSA_3924} (moderate)`]);
  assert.deepEqual(lines.failure, []);
});

test('a high advisory fails in the existing block shape', () => {
  const { findings, failing, lines } = decide({
    minimatch: vulnerability('high', [advisoryObject('high', GHSA_3924)]),
  });
  assert.deepEqual(failing, [finding('minimatch', GHSA_3924, 'high')]);
  assert.deepEqual(findings, [finding('minimatch', GHSA_3924, 'high')]);
  assert.deepEqual(lines.report, [HEADER, `- minimatch: ${GHSA_3924} (high)`]);
  assert.deepEqual(lines.failure, [FAILING_HEADER, `- minimatch: ${GHSA_3924}`]);
});

test('a critical advisory fails in the existing block shape', () => {
  const { failing, lines } = decide({
    minimatch: vulnerability('critical', [advisoryObject('critical', GHSA_3924)]),
  });
  assert.deepEqual(failing, [finding('minimatch', GHSA_3924, 'critical')]);
  assert.deepEqual(lines.report, [HEADER, `- minimatch: ${GHSA_3924} (critical)`]);
  assert.deepEqual(lines.failure, [FAILING_HEADER, `- minimatch: ${GHSA_3924}`]);
});

test('a mixed report prints the low finding before the failing block', () => {
  const { findings, failing, lines } = decide({
    alpha: vulnerability('low', [advisoryObject('low', GHSA_LOW)]),
    beta: vulnerability('high', [advisoryObject('high', GHSA_HIGH)]),
  });
  assert.deepEqual(failing, [finding('beta', GHSA_HIGH, 'high')]);
  assert.deepEqual(findings, [
    finding('alpha', GHSA_LOW, 'low'),
    finding('beta', GHSA_HIGH, 'high'),
  ]);
  assert.deepEqual(lines.report, [
    HEADER,
    `- alpha: ${GHSA_LOW} (low)`,
    `- beta: ${GHSA_HIGH} (high)`,
  ]);
  assert.deepEqual(lines.failure, [FAILING_HEADER, `- beta: ${GHSA_HIGH}`]);
});

test('the aws-cdk-lib string reference inherits the low advisory, not its own severity', () => {
  // The production shape: `aws-cdk-lib` names `minimatch` by string and npm
  // computes its own severity from the chain. Its own value disagrees here, so the
  // map over the advisory object is what decides.
  const { findings, failing, lines } = decide({
    'aws-cdk-lib': vulnerability('critical', ['minimatch']),
    minimatch: vulnerability('low', [advisoryObject('low', GHSA_3924)]),
  });
  assert.deepEqual(failing, []);
  assert.deepEqual(findings, [
    finding('aws-cdk-lib', GHSA_3924, 'low'),
    finding('minimatch', GHSA_3924, 'low'),
  ]);
  assert.deepEqual(lines.report, [
    HEADER,
    `- aws-cdk-lib: ${GHSA_3924} (low)`,
    `- minimatch: ${GHSA_3924} (low)`,
  ]);
  assert.deepEqual(lines.failure, []);
});

test('the aws-cdk-lib string reference inherits a high advisory and fails both packages', () => {
  // Both computed severities disagree downward, so only the advisory object's
  // `high` (through the map) can put either package in the failing block.
  const { findings, failing, lines } = decide({
    'aws-cdk-lib': vulnerability('low', ['minimatch']),
    minimatch: vulnerability('low', [advisoryObject('high', GHSA_3924)]),
  });
  assert.deepEqual(failing, [
    finding('aws-cdk-lib', GHSA_3924, 'high'),
    finding('minimatch', GHSA_3924, 'high'),
  ]);
  assert.deepEqual(findings, [
    finding('aws-cdk-lib', GHSA_3924, 'high'),
    finding('minimatch', GHSA_3924, 'high'),
  ]);
  assert.deepEqual(lines.report, [
    HEADER,
    `- aws-cdk-lib: ${GHSA_3924} (high)`,
    `- minimatch: ${GHSA_3924} (high)`,
  ]);
  assert.deepEqual(lines.failure, [
    FAILING_HEADER,
    `- aws-cdk-lib: ${GHSA_3924}`,
    `- minimatch: ${GHSA_3924}`,
  ]);
});

test('one package with two advisories is judged per advisory', () => {
  const { findings, failing, lines } = decide({
    minimatch: vulnerability('low', [
      advisoryObject('low', GHSA_LOW),
      advisoryObject('high', GHSA_HIGH),
    ]),
  });
  assert.deepEqual(findings, [
    finding('minimatch', GHSA_LOW, 'low'),
    finding('minimatch', GHSA_HIGH, 'high'),
  ]);
  assert.deepEqual(failing, [finding('minimatch', GHSA_HIGH, 'high')]);
  assert.deepEqual(lines.report, [
    HEADER,
    `- minimatch: ${GHSA_LOW} (low)`,
    `- minimatch: ${GHSA_HIGH} (high)`,
  ]);
  assert.deepEqual(lines.failure, [FAILING_HEADER, `- minimatch: ${GHSA_HIGH}`]);
});

test('an unknown severity fails closed', () => {
  const invalid = decide({
    minimatch: vulnerability('severe', [advisoryObject('severe', GHSA_3924)]),
  });
  assert.deepEqual(invalid.findings, [finding('minimatch', GHSA_3924, 'unknown')]);
  assert.deepEqual(invalid.failing, [finding('minimatch', GHSA_3924, 'unknown')]);
  assert.deepEqual(invalid.lines.report, [HEADER, `- minimatch: ${GHSA_3924} (unknown)`]);
  assert.deepEqual(invalid.lines.failure, [FAILING_HEADER, `- minimatch: ${GHSA_3924}`]);

  const missing = decide({
    minimatch: vulnerability(undefined, [advisoryObject(undefined, GHSA_3924)]),
  });
  assert.deepEqual(missing.findings, [finding('minimatch', GHSA_3924, 'unknown')]);
  assert.deepEqual(missing.failing, [finding('minimatch', GHSA_3924, 'unknown')]);
});

test('a package with no recoverable advisory id fails closed', () => {
  const absentReference = decide({
    mystery: vulnerability('low', ['absent-package']),
  });
  assert.deepEqual(absentReference.findings, [finding('mystery', null, 'unknown')]);
  assert.deepEqual(absentReference.failing, [finding('mystery', null, 'unknown')]);
  assert.deepEqual(absentReference.lines.report, [
    HEADER,
    '- mystery: no advisory identifier was reported',
  ]);
  assert.deepEqual(absentReference.lines.failure, [
    FAILING_HEADER,
    '- mystery: no advisory identifier was reported',
  ]);

  const emptyVia = decide({ ghost: vulnerability('high', []) });
  assert.deepEqual(emptyVia.findings, [finding('ghost', null, 'unknown')]);
  assert.deepEqual(emptyVia.failing, [finding('ghost', null, 'unknown')]);
});

test('an empty report reports no advisories and does not fail', () => {
  const { findings, failing, lines } = decide({});
  assert.deepEqual(findings, []);
  assert.deepEqual(failing, []);
  assert.deepEqual(lines.report, ['Production dependency audit (--audit-level high): no advisories reported.']);
  assert.deepEqual(lines.failure, []);

  const absent = decide(undefined);
  assert.deepEqual(absent.findings, []);
  assert.deepEqual(absent.failing, []);
  assert.deepEqual(absent.lines.report, ['Production dependency audit (--audit-level high): no advisories reported.']);
});

test('a cyclic via chain stops at the first repeat and keeps the ids it collected', () => {
  const { findings, failing, lines } = decide({
    alpha: vulnerability('low', [advisoryObject('low', GHSA_LOW), 'beta']),
    beta: vulnerability('low', [advisoryObject('low', GHSA_HIGH), 'alpha']),
  });
  assert.deepEqual(failing, []);
  assert.deepEqual(findings, [
    finding('alpha', GHSA_LOW, 'low'),
    finding('alpha', GHSA_HIGH, 'low'),
    finding('beta', GHSA_HIGH, 'low'),
    finding('beta', GHSA_LOW, 'low'),
  ]);
  assert.deepEqual(lines.report, [
    HEADER,
    `- alpha: ${GHSA_LOW} (low)`,
    `- alpha: ${GHSA_HIGH} (low)`,
    `- beta: ${GHSA_HIGH} (low)`,
    `- beta: ${GHSA_LOW} (low)`,
  ]);
  assert.deepEqual(lines.failure, []);
});

test('an advisory object without a severity falls back to the package severity', () => {
  const moderate = decide({
    minimatch: vulnerability('moderate', [advisoryObject(undefined, GHSA_3924)]),
  });
  assert.deepEqual(moderate.findings, [finding('minimatch', GHSA_3924, 'moderate')]);
  assert.deepEqual(moderate.failing, []);
  assert.deepEqual(moderate.lines.report, [HEADER, `- minimatch: ${GHSA_3924} (moderate)`]);

  const high = decide({
    minimatch: vulnerability('high', [advisoryObject(undefined, GHSA_3924)]),
  });
  assert.deepEqual(high.findings, [finding('minimatch', GHSA_3924, 'high')]);
  assert.deepEqual(high.failing, [finding('minimatch', GHSA_3924, 'high')]);
});

test('the module surface is exactly the four documented exports and the evaluator takes only the report', async () => {
  const exported = await import(pathToFileURL(path.join(repositoryRoot, MODULE)).href);
  assert.deepEqual(Object.keys(exported).sort(),
    ['AUDIT_LEVEL', 'auditCommand', 'evaluateAuditReport', 'formatAuditVerdict']);

  const source = readFileSync(path.join(repositoryRoot, MODULE), 'utf8');
  assert.doesNotMatch(source, /process\.argv\[1\]/, 'a scripts/lib module must not carry a main guard');
  const declared = /export function evaluateAuditReport\(([^)]*)\)/.exec(source);
  assert.ok(declared, 'evaluateAuditReport must remain a plain function declaration');
  assert.equal(declared[1].trim(), 'report',
    'the evaluator takes only the parsed report; the threshold is the module constant');
});

test('the production audit surface carries no per-advisory allowance', () => {
  for (const file of [ENTRY, MODULE]) {
    const source = readFileSync(path.join(repositoryRoot, file), 'utf8');
    assert.doesNotMatch(source, /exception|ignore|allowlist|suppress/i,
      `${file} must not carry an advisory allowance`);
  }
});
