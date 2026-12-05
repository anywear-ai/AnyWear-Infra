import { spawnSync } from 'node:child_process';
import {
  auditCommand,
  evaluateAuditReport,
  formatAuditVerdict,
} from './lib/audit-advisories.mjs';

const { command, args } = auditCommand();
const result = spawnSync(
  command,
  args,
  { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
);

if (result.error) {
  console.error('Unable to run npm audit:', result.error.message);
  process.exit(1);
}

let report;
try {
  report = JSON.parse(result.stdout);
} catch {
  console.error('npm audit did not return valid JSON.');
  if (result.stderr) console.error(result.stderr.trim());
  process.exit(1);
}

const vulnerabilities = report.vulnerabilities ?? {};
const { findings, failing } = evaluateAuditReport(report);
const verdict = formatAuditVerdict({ findings, failing });

// The report block always prints, including every advisory below the threshold;
// only a failing subset adds the second block and exits non-zero.
for (const line of verdict.report) console.log(line);

if (failing.length > 0) {
  for (const line of verdict.failure) console.error(line);
  process.exit(1);
}

if (result.status !== 0 && Object.keys(vulnerabilities).length === 0) {
  console.error(result.stderr?.trim() || 'npm audit failed without reporting vulnerabilities.');
  process.exit(1);
}
