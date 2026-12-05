// Issue #386: the production-dependency audit's severity threshold.
//
// `npm audit` prints every advisory it finds whatever the threshold; the
// threshold decides only which severities fail the run. The script's own decision
// is therefore the gate: this module holds the one threshold constant, builds both
// platform argument vectors from it, and resolves the parsed JSON report to the
// findings that are printed and the subset that fails.
//
// The decision is a pure function over the parsed report so the `high`/`critical`
// failure path is provable inside `npm run check` without spawning npm — the
// production tree carries only the `low` advisory `GHSA-3924-r96c-gp9w` on
// `minimatch`, and on `aws-cdk-lib` only through the string reference
// `via: ["minimatch"]`.
//
// This moves the threshold only. Every advisory is still reported with its
// resolved severity and none is removed from the report; #381 deleted the earlier
// mechanism and this module does not restore it.

export const AUDIT_LEVEL = 'high';

// npm's five report severities, weakest first. The rank order is the decision
// order: a finding fails when its rank reaches `AUDIT_LEVEL`'s.
const NPM_SEVERITIES = Object.freeze(['info', 'low', 'moderate', 'high', 'critical']);
const SEVERITY_RANK = new Map(NPM_SEVERITIES.map((severity, index) => [severity, index]));
const UNKNOWN_SEVERITY = 'unknown';
const NO_ADVISORY_ID = 'no advisory identifier was reported';

const severityOf = (value) => (SEVERITY_RANK.has(value) ? value : UNKNOWN_SEVERITY);
const rankOf = (severity) => SEVERITY_RANK.get(severity) ?? -1;
const failsThreshold = (severity) => severity === UNKNOWN_SEVERITY || rankOf(severity) >= rankOf(AUDIT_LEVEL);

/**
 * The command and argument vector for this platform.
 *
 * Windows needs the `cmd /d /s /c` wrapper with npm's command line as one string;
 * every other platform invokes `npm` directly with separate arguments. Both
 * vectors are built from `AUDIT_LEVEL`, so the flag and the decision cannot drift.
 */
export function auditCommand({ platform = process.platform, comSpec = process.env.ComSpec } = {}) {
  if (platform === 'win32') {
    return {
      command: comSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `npm audit --omit=dev --audit-level ${AUDIT_LEVEL} --json`],
    };
  }
  return { command: 'npm', args: ['audit', '--omit=dev', '--audit-level', AUDIT_LEVEL, '--json'] };
}

const advisoryIdOf = (cause) => {
  const githubId = typeof cause.url === 'string' ? cause.url.match(/GHSA-[\w-]+/)?.[0] : undefined;
  return githubId ?? `npm:${String(cause.source ?? 'unknown')}`;
};

// A `via` string names another package in the same report, so its advisory ids are
// collected by recursing into it. The per-call `seen` set stops a cyclic chain at
// the first repeat; ids already collected are kept.
function collectAdvisoryIds(vulnerabilities, packageName, seen = new Set()) {
  if (seen.has(packageName)) return new Set();
  seen.add(packageName);

  const advisoryIds = new Set();
  for (const cause of vulnerabilities[packageName]?.via ?? []) {
    if (typeof cause === 'string') {
      for (const advisoryId of collectAdvisoryIds(vulnerabilities, cause, seen)) advisoryIds.add(advisoryId);
    } else if (cause !== null && typeof cause === 'object') {
      advisoryIds.add(advisoryIdOf(cause));
    }
  }
  return advisoryIds;
}

/**
 * Resolve a parsed `npm audit --json` report to its findings and failing subset.
 *
 * Each advisory id takes the highest severity any `via` object in the report
 * declares for it; a package's own computed `severity` is the fallback when the
 * referenced object declares none. A package that yields no advisory id keeps
 * today's fail-closed branch: one finding with no identifier and `unknown`
 * severity, which fails.
 *
 * The parameter list is only the report: the threshold is the module constant,
 * never an argument.
 */
export function evaluateAuditReport(report) {
  const vulnerabilities = report?.vulnerabilities ?? {};

  // The advisory object defines the severity; the string-only package inherits it
  // through the map. An unrecognised or missing advisory severity is left out so
  // the package's computed severity is consulted instead.
  const advisorySeverities = new Map();
  for (const vulnerability of Object.values(vulnerabilities)) {
    for (const cause of vulnerability?.via ?? []) {
      if (cause === null || typeof cause !== 'object') continue;
      const severity = severityOf(cause.severity);
      if (severity === UNKNOWN_SEVERITY) continue;
      const advisoryId = advisoryIdOf(cause);
      const known = advisorySeverities.get(advisoryId);
      if (known === undefined || rankOf(severity) > rankOf(known)) advisorySeverities.set(advisoryId, severity);
    }
  }

  const findings = [];
  const failing = [];
  for (const packageName of Object.keys(vulnerabilities)) {
    const vulnerability = vulnerabilities[packageName];
    const add = (advisoryId, severity) => {
      const finding = { package: packageName, advisoryId, severity };
      findings.push(finding);
      if (failsThreshold(severity)) failing.push(finding);
    };

    const advisoryIds = collectAdvisoryIds(vulnerabilities, packageName);
    if (advisoryIds.size === 0) {
      add(null, UNKNOWN_SEVERITY);
      continue;
    }
    for (const advisoryId of advisoryIds) {
      add(advisoryId, advisorySeverities.get(advisoryId) ?? severityOf(vulnerability?.severity));
    }
  }
  return { findings, failing };
}

const formatReportLine = ({ package: packageName, advisoryId, severity }) => (advisoryId === null
  ? `- ${packageName}: ${NO_ADVISORY_ID}`
  : `- ${packageName}: ${advisoryId} (${severity})`);

const formatFailureLine = ({ package: packageName, advisoryId }) => (advisoryId === null
  ? `- ${packageName}: ${NO_ADVISORY_ID}`
  : `- ${packageName}: ${advisoryId}`);

/**
 * The exact lines the entry prints: the report block always, the failing block
 * only when something fails. Both are returned as arrays, so the entry decides the
 * streams and the exit code.
 */
export function formatAuditVerdict({ findings, failing }) {
  const report = findings.length === 0
    ? [`Production dependency audit (--audit-level ${AUDIT_LEVEL}): no advisories reported.`]
    : [
      `Production dependency audit (--audit-level ${AUDIT_LEVEL}):`,
      ...findings.map(formatReportLine),
    ];
  const failure = failing.length === 0
    ? []
    : ['Unapproved production dependency advisories:', ...failing.map(formatFailureLine)];
  return { report, failure };
}
