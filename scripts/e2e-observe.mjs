import { pathToFileURL } from 'node:url';
import { SHA } from './lib/json-contract.mjs';
import { dispatchedPair, observeGateRun, recordGateOutcome, RUN_READ_ATTEMPTS,
  runReadWaits } from './e2e-dispatch.mjs';

// #338/#354: the deploy chain's gate recorder. It is the `e2e-gate` job's last
// step and runs under `if: always()`, so every deployment run that took the hold
// ends with exactly one outcome line in its step summary and its `outcome` step
// output. The step never changes the `deploy` job's conclusion.
//
// The outcome is one of three values. `passed` and `failed` are verdicts
// the observation formed: the dispatched run concluded success, or it concluded
// otherwise, or the 55-minute hold ceiling fired, or the dispatch receipt proves
// nothing was submitted. `unobserved` means no verdict was formed — the dispatched
// run could not be read, every bounded by-id read answered `404`, a read failed
// another way, or a run may exist that this step cannot name — and the step exits
// non-zero, because an unknown gate outcome is never recorded as a good one.
//
// The record names the run when one was recorded, the reads it made, the wait
// schedule's total and the dispatch receipt, so a reader can tell a slow-visible
// run from a lost one.
//
// #416: for the deploy chain's Runtime deployment the record also carries the
// qualification pair. The expected pair is derived from the same inputs the
// dispatch used, and a green run whose name states any other pair — or a shape this
// reader does not know — is recorded `failed` with the refusal text as its one
// outcome line and exits non-zero. The `deploy` job's own conclusion is untouched:
// a refused gate is a red gate job, not a failed deployment.
const WAITS_MS = runReadWaits().reduce((total, milliseconds) => total + milliseconds, 0);
const READ_FAILURES = Object.freeze(['not-readable', 'read-failed', 'id-mismatch', 'deadline-reached']);
const readFailureOf = error => (READ_FAILURES.includes(error?.code) ? error.code : 'read-failed');
const firstLine = text => String(text ?? '').split('\n')[0];

export async function runGateObservation(
  { env = process.env, run, wait, out = process.stdout, now = Date.now } = {}) {
  const runId = env.E2E_RUN_ID;
  const runUrl = env.E2E_RUN_URL;
  const receipt = typeof env.E2E_RECEIPT === 'string' && env.E2E_RECEIPT !== ''
    ? env.E2E_RECEIPT : undefined;
  // The outcome names the deployed Service commit, which the workflow carries
  // directly and, for a release operation, inside the sealed artifact tag.
  const taggedCommit = typeof env.SERVICE_ARTIFACT_TAG === 'string'
    && /^service-artifacts-[0-9a-f]{40}$/.test(env.SERVICE_ARTIFACT_TAG)
    ? env.SERVICE_ARTIFACT_TAG.slice('service-artifacts-'.length) : undefined;
  const serviceCommit = [env.SERVICE_COMMIT, taggedCommit]
    .find(value => typeof value === 'string' && value !== '');
  // #416: the outcome line names the agent half of the pair when this deployment
  // dispatched one. The scheduled entry's own `full` run carries the same value and
  // takes no pair assertion, so it is read from the environment rather than only
  // from `dispatchedPair`.
  const agentCommit = typeof env.AGENT_COMMIT === 'string' && SHA.test(env.AGENT_COMMIT)
    ? env.AGENT_COMMIT : undefined;
  const tuple = {
    ...(serviceCommit === undefined ? {} : { service_commit: serviceCommit }),
    ...(agentCommit === undefined ? {} : { agent_commit: agentCommit }),
  };
  const recordedRun = {};
  const numericRunId = Number(runId);
  if (Number.isSafeInteger(numericRunId) && numericRunId > 0) recordedRun.run_id = numericRunId;
  if (typeof runUrl === 'string' && runUrl !== '') recordedRun.run_url = runUrl;
  const receiptField = receipt === undefined ? {} : { receipt };
  const noRun = recordedRun.run_id === undefined && recordedRun.run_url === undefined;
  if (noRun) {
    // Only a receipt that proves nothing was submitted keeps the deployment's
    // stated outcome; any other receipt (or none) may name a run this step cannot
    // see, which is exactly what `unobserved` reports.
    if (receipt === 'not_submitted') {
      await recordGateOutcome({ env, out, result: { outcome: 'failed', ...receiptField,
        reason: 'no dispatched run id or URL was recorded by the dispatch step (receipt: not_submitted),'
          + ' so this deployment names no gate run', ...tuple } });
      return 0;
    }
    const cause = receipt === undefined
      ? 'no dispatched run id or URL was recorded and the dispatch step wrote no receipt'
      : `the dispatch step recorded receipt ${receipt}, so a run may exist that this step cannot name`;
    await recordGateOutcome({ env, out, result: { outcome: 'unobserved', ...recordedRun, ...receiptField,
      reads: 0, attempts: RUN_READ_ATTEMPTS, waits_ms: WAITS_MS, elapsed_ms: 0,
      read_failure: 'read-failed', read_cause: cause,
      reason: 'no dispatched run could be identified, so no gate verdict was recorded', ...tuple } });
    return 1;
  }
  // #416: the pair this deployment dispatched, derived from the same inputs
  // `gatePayload` builds the dispatch from, so the expectation and the assertion
  // cannot diverge. Only the deploy chain's Runtime row names a pair; a manual
  // Runtime deployment and every Client publication dispatch a `smoke` and assert
  // none. A deployment that says it dispatched a pair but cannot state it is
  // refused here, before the run name is trusted.
  let expectedPair;
  try {
    expectedPair = dispatchedPair(env);
  } catch (error) {
    await recordGateOutcome({ env, out, result: { outcome: 'failed', ...recordedRun, ...receiptField,
      reason: 'the qualification pair this deployment dispatched could not be derived from its inputs'
        + ` (${firstLine(error?.message ?? error)}), so the dispatched run's name cannot be checked`, ...tuple } });
    return 1;
  }
  let result;
  try {
    result = await observeGateRun({ env, run, wait, out, now, runId, runUrl, expectedPair });
  } catch (error) {
    await recordGateOutcome({ env, out, result: { outcome: 'unobserved', ...recordedRun, ...receiptField,
      reads: Number.isSafeInteger(error?.reads) ? error.reads : 0,
      attempts: Number.isSafeInteger(error?.attempts) ? error.attempts : RUN_READ_ATTEMPTS,
      waits_ms: Number.isSafeInteger(error?.waitsMs) ? error.waitsMs : WAITS_MS,
      elapsed_ms: Number.isSafeInteger(error?.elapsedMs) ? error.elapsedMs : 0,
      read_failure: readFailureOf(error),
      read_cause: firstLine(error?.cause?.message ?? error?.cause ?? error?.message ?? error),
      reason: 'the dispatched gate run could not be read, so no gate verdict was recorded', ...tuple } });
    return 1;
  }
  await recordGateOutcome({ env, out, result: { ...result, ...receiptField, ...tuple } });
  // #416: a refused pair is recorded `failed` and exits non-zero, so the gate job
  // turns red while the deployment's own `deploy` job conclusion is untouched.
  return result.refused === true ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runGateObservation();
}
