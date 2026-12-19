import { execFile } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
// #416: `e2e-admission.mjs` imports `E2E_REPOSITORY` from this module, so the
// repository identity is initialized in a leaf module first and only then is the
// run-name prefix read from the module that imports it back. The order of these two
// module requests is load-bearing: `e2e-admission.mjs` reads the repository identity
// in its own body, and `e2e-repository.mjs` has no dependency on either entry.
import { E2E_REPOSITORY } from './lib/e2e-repository.mjs';
import { E2E_FULL_RUN_NAME_PREFIX } from './e2e-admission.mjs';
import { DIGEST, matches, parseJson, SHA } from './lib/json-contract.mjs';
import { DELIVERY_TRIGGER_OPERATIONS, dispatchingRunUrl } from './lib/delivery-inputs.mjs';
import { readCreatedRunById, RUN_READ_ATTEMPTS } from './lib/created-run-read.mjs';
import { validateOperationInputs } from './runtime-operation.mjs';

// Re-exported, never redefined: the one definition is `scripts/lib/e2e-repository.mjs`.
export { E2E_REPOSITORY };

// #354: the by-id read of the run this process just created has one
// implementation, `scripts/lib/created-run-read.mjs`, byte-identical to the copies
// AnyWear-Service and AnyWear-Client vendor. The three policy symbols are
// re-exported, never redefined, so their existing importers keep working and the
// definition stays in one file; `test/scripts/entry-manifest.test.mjs` fails a
// second exported definition across `lib/contracts.mjs` and `scripts/`.
export { RUN_READ_ATTEMPTS, RUN_READ_WAIT_MS, runReadWaits } from './lib/created-run-read.mjs';

// The deploy chain's gate dispatch and observation (#226, #338). After `deploy`
// succeeded for `deploy-runtime`, this dispatches the E2E `beta-e2e.yml`
// gate run that judges the tuple the deployment left live. For
// `delivery_trigger=deploy` the job then reads that run to a terminal state: the
// deployment run — and with it `anywear-infra-runtime` — stays alive for the
// gate run, so a later merge waits in the group instead of replacing the
// tuple under test. The ceiling is 55 minutes from the moment the dispatched run
// was created, under the one-hour lifetime of the observation token that is minted
// immediately before the dispatch; the job's `timeout-minutes` is 65, so the
// observation's own deadline fires first and the recorder still runs. A red
// gate run is a red E2E run and never a failed deployment. The job holds no
// AWS credential and no environment; its only token is one App installation token
// narrowed to AnyWear-E2E with `actions: write`.
//
// The dispatch is sent on every invocation: a re-run is a deliberate redeploy, and
// `anywear-infra-runtime` (`cancel-in-progress: false`, `queue: max`) orders it
// behind the holder instead of replacing it, so no pre-dispatch lookup suppresses
// it. The dispatch response names the created run, and that run is verified by id.
// Only when the response names no run id does the fallback use `display_title`,
// which for a `workflow_dispatch` run is exactly its `run-name`; the receiving
// workflow renders `dispatched_by` into that name, and this run's own URL is the
// value it sends.
const execute = promisify(execFile);
export const E2E_WORKFLOW = 'beta-e2e.yml';
export const E2E_REF = 'main';
export const ACTIVE_RUN_STATUSES = Object.freeze(['queued', 'in_progress']);
/** The hold ends at most 55 minutes after the dispatched run was created (#338). */
export const HOLD_CEILING_MS = 55 * 60 * 1000;
/** Read the dispatched run at least once every 30 seconds, well inside the design's 90-second bound. */
export const OBSERVATION_INTERVAL_MS = 30_000;
const WORKFLOW_PATH = `repos/${E2E_REPOSITORY}/actions/workflows/${E2E_WORKFLOW}`;
const MAX_BUFFER = 10 * 1024 * 1024;
const GH_OPTIONS = { timeout: 60_000, maxBuffer: MAX_BUFFER };

/**
 * The qualification pair this run's entry event dispatched, or `null` when the
 * entry names none (ADR 0033 §7). Only the deploy chain's Runtime row names a pair:
 * `deploy-runtime` with `delivery_trigger=deploy` reads the live agent identity
 * before it dispatches (#416), freezes it into the gate payload and asserts the
 * dispatched run's name against these same values. A manual Runtime deployment and
 * every Client publication dispatch a `smoke` and name no member.
 *
 * The dispatch (`gatePayload`) and the gate job's read-back of the run name both take
 * the pair from here, so the expectation and the assertion cannot diverge. A value
 * that cannot be named is refused, never degraded to a Service-only expectation:
 * the automatic chain either names both revisions or dispatches nothing.
 */
export function dispatchedPair(env = process.env) {
  if (env.INFRA_OPERATION !== 'deploy-runtime' || env.DELIVERY_TRIGGER !== 'deploy') return null;
  return Object.freeze({
    service_commit: matches(env.SERVICE_COMMIT, SHA, 'deployed Service commit'),
    agent_commit: matches(env.AGENT_COMMIT, SHA, 'live agent commit'),
  });
}

// The one shape each live-agent value must have before the pair can be dispatched.
// The commit and digest are the `GET <AGENT_URL>/chat/health` fields the E2E gate compares
// with the dispatch expectation; the URL is the endpoint it reads.
const HTTPS_URL = /^https:\/\/[^\s]+$/;

/**
 * The exact dispatch payload for this run's entry event, per ADR 0033 §7 and §8:
 * a Service merge sends `full` with `deploy-gate`, the deployed Service commit and —
 * #416 — the live agent identity it read before the dispatch; a manual Runtime
 * deployment and every Client publication send `smoke` with `deploy-smoke` and no
 * expected commits. All carry `worker_slot_offset=0` and this run's URL as
 * `dispatched_by`.
 *
 * The three agent keys are added only for the `deploy` trigger, so the `manual` and
 * `publish` smoke payloads stay exactly as they were and the receiving workflow's
 * scope rule (the agent triple is `full`-only) is matched by construction.
 */
export function gatePayload(env = process.env) {
  if (!DELIVERY_TRIGGER_OPERATIONS.includes(env.INFRA_OPERATION)) {
    throw new Error(`Only ${DELIVERY_TRIGGER_OPERATIONS.join(' and ')} dispatches a gate run`);
  }
  const dispatchedBy = dispatchingRunUrl(env);
  // Issue #344: the Client publication dispatches the post-publication `smoke`
  // inside its own held run. It is the same row a manual Runtime deployment sends:
  // a publication takes no `full` gate, so it names no expected commit.
  if (env.INFRA_OPERATION === 'publish-client') {
    if (env.DELIVERY_TRIGGER !== 'publish' && env.DELIVERY_TRIGGER !== 'manual') {
      throw new Error('publish-client requires delivery_trigger=publish or manual to dispatch a gate run');
    }
    return { operation: 'smoke', trigger: 'deploy-smoke', worker_slot_offset: '0', dispatched_by: dispatchedBy };
  }
  if (env.DELIVERY_TRIGGER === 'deploy') {
    // #416: the pair is the dispatch expectation. The commit shapes are checked by
    // `dispatchedPair`, and the digest and endpoint are checked here in the same
    // fail-closed style, so the deploy chain cannot dispatch a payload whose pair
    // cannot be named.
    const expected = dispatchedPair(env);
    matches(env.AGENT_IMAGE_DIGEST, DIGEST, 'live agent image digest');
    matches(env.AGENT_URL, HTTPS_URL, 'live agent URL');
    return { operation: 'full', trigger: 'deploy-gate',
      expected_service_commit: expected.service_commit,
      expected_agent_commit: expected.agent_commit,
      expected_agent_image_digest: env.AGENT_IMAGE_DIGEST,
      agent_url: env.AGENT_URL,
      worker_slot_offset: '0', dispatched_by: dispatchedBy };
  }
  if (env.DELIVERY_TRIGGER === 'manual') {
    // No expected commits: this operation deployed the Service tuple, not a Client one.
    return { operation: 'smoke', trigger: 'deploy-smoke', worker_slot_offset: '0', dispatched_by: dispatchedBy };
  }
  throw new Error('deploy-runtime requires delivery_trigger=deploy or manual to dispatch a gate run');
}

// #416: the dispatched gate run's name is the pair's carrier (ADR 0033 §7, ADR 0027
// §4). The run name is a cross-repository read contract: four ` · ` segments,
// `Beta E2E gate: <operation> · <trigger> · <third> · by <dispatcher>`, with the
// third segment one of
//
//   -                      no expected Service commit (pre-change shape)
//   <40-hex>               a Service commit only (pre-change shape)
//   service=<sha|-> agent=<sha|->  the pair shape; `agent=-` names the Service alone
//
// This reader accepts exactly those shapes and refuses anything else instead of
// guessing the nearest one: a fifth segment, a missing segment, a `service=` without
// an `agent=` label, malformed hex, `service=- agent=<sha>` (an agent without the
// Service it serves) and any other text are all unknown shapes. The `full` prefix is
// imported from `e2e-admission.mjs`, which filters the repository run list on the
// same frozen constant, so both readers share one definition of the gate's name.
const PRE_CHANGE_SERVICE = /^[0-9a-f]{40}$/;
const PAIR_MEMBER = /^service=([0-9a-f]{40}|-) agent=([0-9a-f]{40}|-)$/;

/** A run name that does not state one of the documented shapes. */
export class GateRunNameError extends Error {
  constructor({ displayTitle, segment, reason }) {
    super(reason);
    this.name = 'GateRunNameError';
    this.displayTitle = displayTitle;
    this.segment = segment;
  }
}

/** The operator-visible refusal: a dispatched run whose name is not this deployment's pair. */
export class GateRunRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'GateRunRefusal';
  }
}

const thirdSegmentOf = (displayTitle) => {
  const segments = typeof displayTitle === 'string' ? displayTitle.split(' · ') : [];
  return segments.length >= 3 ? segments[2] : String(displayTitle ?? '');
};

const unknownRunName = (displayTitle, reason) => new GateRunNameError({
  displayTitle, segment: thirdSegmentOf(displayTitle), reason,
});

/**
 * Parse the dispatched run's `display_title` into the shape its third segment
 * states: `pair`, `service-only`, `pre-change-none` (no expected Service commit) or
 * `pre-change-service` (a Service commit only). A name outside the documented
 * grammar throws `GateRunNameError`, carrying the third segment so the refusal can
 * quote it.
 *
 * `service=- agent=-` is the new shape's way of naming no member — the `smoke` and
 * `reconcile` naming — so it parses as `pre-change-none`, exactly as the bare `-`
 * does. `service=- agent=<sha>` is refused: an agent revision is only named as the
 * Service it serves.
 */
export function parseGateRunName(displayTitle) {
  if (typeof displayTitle !== 'string' || displayTitle === '') {
    throw unknownRunName(displayTitle, 'the dispatched run states no run name');
  }
  // Only the release-gating run carries a qualification verdict, and the `full`
  // prefix is the same one the pre-mutation admission filters on.
  if (!displayTitle.startsWith(`${E2E_FULL_RUN_NAME_PREFIX} · `)) {
    throw unknownRunName(displayTitle, `the run name does not start with "${E2E_FULL_RUN_NAME_PREFIX}"`);
  }
  const segments = displayTitle.split(' · ');
  if (segments.length !== 4) {
    throw unknownRunName(displayTitle, `the run name has ${segments.length} segments, not 4`);
  }
  const [, trigger, third, by] = segments;
  if (trigger === '' || /\s/.test(trigger)) {
    throw unknownRunName(displayTitle, `the run name states no trigger in its second segment ("${trigger}")`);
  }
  if (!/^by \S/.test(by)) {
    throw unknownRunName(displayTitle, `the run name states no dispatcher in its fourth segment ("${by}")`);
  }
  if (third === '-') return Object.freeze({ shape: 'pre-change-none' });
  if (PRE_CHANGE_SERVICE.test(third)) {
    return Object.freeze({ shape: 'pre-change-service', service_commit: third });
  }
  const members = PAIR_MEMBER.exec(third);
  if (members === null) throw unknownRunName(displayTitle, `the third segment "${third}" is not a documented shape`);
  const [, service, agent] = members;
  if (service === '-' && agent === '-') return Object.freeze({ shape: 'pre-change-none' });
  if (service === '-') throw unknownRunName(displayTitle, `the third segment "${third}" names an agent without a Service`);
  if (agent === '-') return Object.freeze({ shape: 'service-only', service_commit: service });
  return Object.freeze({ shape: 'pair', service_commit: service, agent_commit: agent });
}

/** `service=<sha> agent=<sha>` for an expected pair; `agent=-` when no agent is named. */
const dispatchedLabel = expected => `service=${expected?.service_commit ?? ''}`
  + ` agent=${expected?.agent_commit ?? '-'}`;

/**
 * Assert that the dispatched run's name states exactly the pair this deployment
 * dispatched. Returns the parsed shape or throws `GateRunRefusal` with the
 * operator-visible refusal:
 *
 *   - an unknown shape names the run, its whole name, the third segment and the
 *     dispatched pair;
 *   - a recognized shape that states another pair (or another Service commit, or a
 *     Service-only name when this deployment dispatched a pair) quotes the third
 *     segment verbatim and names the dispatched pair.
 *
 * `expected.agent_commit` of `null`/`undefined` is the service-only expectation, so
 * a dispatched `service=<sha> agent=-` is asserted the same way.
 */
export function assertRunNamesPair({ display_title: displayTitle, run_url: runUrl } = {}, expected = {}) {
  const dispatched = dispatchedLabel(expected);
  let parsed;
  try {
    parsed = parseGateRunName(displayTitle);
  } catch (error) {
    if (!(error instanceof GateRunNameError)) throw error;
    const named = typeof displayTitle === 'string' ? displayTitle : String(displayTitle ?? '');
    throw new GateRunRefusal(`Refusing the gate: the dispatched gate run ${runUrl} is named "${named}",`
      + ` whose third segment "${error.segment}" is neither "-", a Service commit, nor`
      + ` "service=<sha> agent=<sha>"; this deployment dispatched ${dispatched}.`);
  }
  const agentCommit = expected.agent_commit ?? null;
  const statesThePair = agentCommit === null
    ? parsed.shape === 'service-only' && parsed.service_commit === expected.service_commit
    : parsed.shape === 'pair' && parsed.service_commit === expected.service_commit
      && parsed.agent_commit === agentCommit;
  if (!statesThePair) {
    throw new GateRunRefusal(`Refusing the gate: the dispatched gate run ${runUrl} is named`
      + ` "${thirdSegmentOf(displayTitle)}", not the pair this deployment dispatched (${dispatched}).`);
  }
  return parsed;
}

/**
 * `gh workflow run` does not expose `return_run_details`, so the dispatch goes
 * through the REST endpoint via `gh api`. All workflow inputs are strings; the one
 * boolean field travels typed with `-F`.
 */
export function dispatchArguments(payload) {
  return ['api', '--method', 'POST', `${WORKFLOW_PATH}/dispatches`,
    '-f', `ref=${E2E_REF}`,
    '-F', 'return_run_details=true',
    ...Object.entries(payload).flatMap(([name, value]) => ['-f', `inputs[${name}]=${value}`])];
}

/** The queued and in-progress runs of the target workflow, newest first as returned. */
export async function listActiveRuns(run, env) {
  const runs = [];
  for (const status of ACTIVE_RUN_STATUSES) {
    const response = parseJson((await run('gh', ['api', `${WORKFLOW_PATH}/runs?status=${status}&per_page=100`],
      { env, ...GH_OPTIONS })).stdout);
    if (!Array.isArray(response?.workflow_runs)) throw new Error(`The ${status} gate run list is malformed`);
    runs.push(...response.workflow_runs);
  }
  return runs;
}

/** The active run an earlier attempt of this dispatcher created, matched by its own URL. */
export function findDispatchedRun(runs, key) {
  return (runs ?? []).find(entry => typeof entry?.display_title === 'string' && entry.display_title.includes(key));
}

export const FALLBACK_ATTEMPTS = 5;
export const FALLBACK_WAIT_MS = 3_000;

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const firstText = (...values) => values.find(value => typeof value === 'string' && value !== '');
const gateRunUrl = id => `https://github.com/${E2E_REPOSITORY}/actions/runs/${id}`;

/** The run id the dispatch response names, or `undefined` when it names none usable. */
function dispatchedRunId(details) {
  const id = details?.workflow_run_id;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * Expose the dispatched run and the dispatch receipt to the workflow step that
 * observes it. The workflow step owns the output file (`GITHUB_OUTPUT`); this
 * appends the run URL, the run id and the receipt together, in that order, in one
 * write, so a step that reaches a decision publishes exactly once. A value that is
 * not known is omitted, so the observation can fall back from the id to the URL and
 * read a receipt whose run it cannot name.
 */
async function publishDispatchedRun(env, runUrl, runId, receipt) {
  if (typeof env.GITHUB_OUTPUT !== 'string' || env.GITHUB_OUTPUT === '') return;
  const lines = [];
  if (typeof runUrl === 'string' && runUrl !== '') lines.push(`run_url=${runUrl}`);
  if (Number.isSafeInteger(runId) && runId > 0) lines.push(`run_id=${runId}`);
  if (typeof receipt === 'string' && receipt !== '') lines.push(`receipt=${receipt}`);
  if (lines.length > 0) await appendFile(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

/**
 * Whether a failed dispatch `POST` proves the request was refused. The status is
 * read from the first error line: a `400`, `403`, `404`, `409` or `422` rejects the
 * request, so nothing was submitted. Any other failure — a `5xx`, a timeout, no
 * status at all — may have been accepted before it broke.
 */
function dispatchRefused(error) {
  const line = [error?.stderr, error?.stdout, error?.message]
    .flatMap(value => String(value ?? '').split('\n'))
    .map(value => value.trim())
    .find(value => value !== '') ?? '';
  return /\b(?:400|403|404|409|422)\b/.test(line);
}

/**
 * The fallback when the dispatch response names no run id: look the created run up
 * in the target's active runs, keyed on this run's URL in its `display_title`. A
 * freshly created run can enter that list before its title settles, so one
 * immediate read is not enough; the attempts and the wait between them are
 * injected so tests observe the bound without sleeping.
 */
async function pollDispatchedRun({ run, ghEnv, key, attempts, wait }) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const match = findDispatchedRun(await listActiveRuns(run, ghEnv), key);
      if (match) return match;
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await wait(FALLBACK_WAIT_MS);
  }
  const cause = lastError === undefined
    ? 'the run was dropped at birth or named differently'
    : `the last listing failed: ${lastError?.message ?? lastError}`;
  throw new Error(`No active gate run carried ${key} after ${attempts} attempts: ${cause}`);
}

/**
 * The by-id read of the run the dispatch created (#342, unified by #354). The
 * module owns the retry policy: only a `404` is retried, against the same id, five
 * reads in total with a doubling wait between them (15 seconds), and it rejects a
 * run already terminal with a conclusion other than `success`, which no retry
 * could make readable. The dispatch itself is never repeated.
 */
async function readDispatchedRunById({ run, ghEnv, id, runUrl, attempts, wait, out }) {
  return readCreatedRunById({
    read: async path => parseJson((await run('gh', ['api', path], { env: ghEnv, ...GH_OPTIONS })).stdout),
    repository: E2E_REPOSITORY,
    runId: id,
    runUrl,
    label: 'the dispatched gate run',
    attempts,
    wait,
    log: line => out.write(`${line}\n`),
    requireSuccess: true,
  });
}

/**
 * Dispatch the gate run and prove the dispatch. There is no pre-dispatch lookup:
 * every invocation dispatches, because a re-run is a deliberate redeploy and this
 * run's `anywear-infra-runtime` queue (`cancel-in-progress: false`, `queue: max`)
 * already orders it behind the holder instead of replacing it.
 *
 * When the response names the created run, read that run by id — retrying only a
 * `404` and rejecting a run already terminal with a non-`success` conclusion
 * (#342) — and accept it when the API returns the same id, never the title, which
 * can lag the run itself. When the response names no run id, poll the active-run
 * list for this run's URL a bounded number of attempts and fail only after they
 * are exhausted, which still catches a run dropped at birth by a full `queue: max`
 * queue.
 *
 * #338: the created run's id and URL are also appended to the workflow step's
 * `GITHUB_OUTPUT`, so the job's final step can observe exactly the run this
 * dispatch created. #354 adds the dispatch receipt to the same write: `created`,
 * `not_submitted` or `acceptance_unknown`, decided by how far the dispatch got, so
 * the recorder can tell "nothing was submitted" from "a run may exist that this
 * step cannot name".
 *
 * Issue #344: the body is shared with the scheduled entry, whose payload is built
 * from its own operation menu; only the payload differs.
 */
export async function dispatchRun({ env = process.env, run = execute, out = process.stdout, payload,
  attempts = FALLBACK_ATTEMPTS, readAttempts = RUN_READ_ATTEMPTS, wait = sleep } = {}) {
  if (typeof env.GH_TOKEN !== 'string' || !env.GH_TOKEN) {
    throw new Error('A write-scoped AnyWear-E2E App token is required to dispatch the gate run');
  }
  const key = payload.dispatched_by;
  const ghEnv = { ...process.env, GH_TOKEN: env.GH_TOKEN, GH_TELEMETRY: 'disabled' };
  // The receipt names what the dispatch step can prove about this dispatch. The
  // single `finally` below writes it with the run, in one append, on every path.
  let receipt = 'not_submitted';
  let runUrl;
  let runId;
  try {
    let details;
    // The POST may have been accepted even when its response never arrives, so only
    // a status that proves refusal records `not_submitted`; every other failure is
    // `acceptance_unknown` and the observation records `unobserved`.
    try {
      details = parseJson((await run('gh', dispatchArguments(payload), { env: ghEnv, ...GH_OPTIONS })).stdout);
    } catch (error) {
      receipt = dispatchRefused(error) ? 'not_submitted' : 'acceptance_unknown';
      throw error;
    }
    receipt = 'created';
    const id = dispatchedRunId(details);
    // Print the URL the dispatch response names before reading the run back, so the
    // operator has it even if the verification fails.
    const dispatchedUrl = firstText(details?.html_url, details?.run_url, id === undefined ? undefined : gateRunUrl(id));
    out.write(`Dispatched gate run ${payload.operation}/${payload.trigger}${dispatchedUrl ? ` as ${dispatchedUrl}` : ''}\n`);
    if (id !== undefined) {
      // The response names the created run, so publish it before the read-back that
      // can fail, and let the observation still find a run the dispatcher could not
      // verify. The browsable URL is the response's `html_url`, or the one built
      // from the id; a response's API `run_url` is only a last resort for display.
      const observedUrl = firstText(details?.html_url, gateRunUrl(id));
      runUrl = observedUrl;
      runId = id;
      // The dispatch response names the run it created, so verify that run by id. The
      // module retries a `404` before the run is readable against the same id, rejects
      // a run already terminal with a non-`success` conclusion, and the dispatch is
      // never sent twice (#342, #354).
      const created = await readDispatchedRunById({ run, ghEnv, id, runUrl: observedUrl, attempts: readAttempts, wait, out });
      runUrl = firstText(created.html_url, observedUrl);
      return { dispatched: true, payload, run_url: runUrl, run_id: id, receipt };
    }
    out.write(`The dispatch response carried no run id; looking for ${key} in the target's active runs.\n`);
    const match = await pollDispatchedRun({ run, ghEnv, key, attempts, wait });
    out.write(`Gate run dispatched by ${key}: ${match.html_url}\n`);
    const matchId = Number.isSafeInteger(match.id) && match.id > 0 ? match.id : undefined;
    runUrl = match.html_url;
    runId = matchId;
    return { dispatched: true, payload, run_url: runUrl, run_id: matchId, receipt };
  } finally {
    await publishDispatchedRun(env, runUrl, runId, receipt);
  }
}

/**
 * Build this run's payload and dispatch it. The payload is built before
 * `dispatchRun` is called, so a failure here publishes `receipt=not_submitted`
 * itself — the only write outside `dispatchRun`'s single `finally` — and the two
 * never write together.
 *
 * #416: the gate job's live-agent identity rides `AGENT_COMMIT`, which is also the
 * `deploy-agent` artifact input's environment name, and `validateOperationInputs`
 * refuses that input on every other operation. The credential-free preflight has
 * already proved the dispatch's own operation inputs, so the gate job's live read is
 * removed from the copy validated here; `gatePayload` validates it as the
 * qualification pair, and the deploy-agent scope rule still refuses an actual
 * dispatch input at the preflight that reads it.
 */
export async function dispatchGateRun({ env = process.env, ...options } = {}) {
  let payload;
  try {
    validateOperationInputs({ ...env, AGENT_COMMIT: '' });
    payload = gatePayload(env);
  } catch (error) {
    await publishDispatchedRun(env, undefined, undefined, 'not_submitted');
    throw error;
  }
  return dispatchRun({ env, ...options, payload });
}

/** The run id to observe: the dispatch output, or the trailing `/runs/<id>` of its URL. */
function observedRunId({ runId, runUrl }) {
  const direct = Number(runId);
  if (Number.isSafeInteger(direct) && direct > 0) return direct;
  const match = /\/runs\/(\d+)\/?$/.exec(String(runUrl ?? ''));
  if (match) return Number(match[1]);
  throw new Error('No dispatched gate run id or URL is available to observe');
}

/** `created_at + ceiling`, or the entry time plus the ceiling when the run names no usable `created_at`. */
function holdDeadline(createdAt, fallback, ceilingMs) {
  const created = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN;
  return (Number.isFinite(created) ? created : fallback) + ceilingMs;
}

const ceilingMinutes = ceilingMs => Math.round(ceilingMs / 60_000);

function ceilingOutcome({ runId, runUrl, current, ceilingMs }) {
  const minutes = ceilingMinutes(ceilingMs);
  // The ceiling is the hold's own bound, not a broken read: the record carries no
  // `conclusion` and no `read_failure`, so it cannot be mistaken for a verdict.
  return { outcome: 'failed', run_id: runId, run_url: runUrl,
    failed_jobs: [], status: current?.status,
    reason: `the run had not reached a terminal state when the ${minutes}-minute hold ceiling was reached`
      + ` (last status ${current?.status ?? 'unknown'})`,
    ceiling: true, ceiling_ms: ceilingMs };
}

/**
 * The names of the jobs that stopped the run, in API order, or the cause when the
 * job list could not be read. `skipped` is not a failure: the E2E workflow skips the
 * jobs a non-`full` operation does not need. A job-list read that fails never
 * changes the conclusion the run itself established: the caller records the
 * conclusion and the note instead of failing the observation.
 */
async function failedJobNames({ run, ghEnv, runId }) {
  let body;
  try {
    body = parseJson((await run('gh', ['api', `repos/${E2E_REPOSITORY}/actions/runs/${runId}/jobs`],
      { env: ghEnv, ...GH_OPTIONS })).stdout);
  } catch (error) {
    return { jobs: [], note: `${error?.message ?? error}` };
  }
  if (!Array.isArray(body?.jobs)) return { jobs: [], note: 'the response is not a job list' };
  return { jobs: body.jobs
    .filter(job => job?.conclusion !== 'success' && job?.conclusion !== 'skipped')
    .map(job => job?.name)
    .filter(name => typeof name === 'string' && name !== '') };
}

/**
 * Read the dispatched run until it is `completed`, on a fixed interval, and never
 * past `created_at + HOLD_CEILING_MS` (#338). `passed` means the E2E run
 * concluded `success`. A terminal non-success run returns `failed` with the failed
 * jobs, or with the job-list cause when that list could not be read, and the
 * ceiling returns `failed` with
 * `ceiling: true` so the recorder writes a `::warning`. A read failure is thrown as
 * the shared module's `RunReadError`: a run that could not be read is not a
 * verdict, so the recorder records `unobserved` instead of inventing one.
 *
 * The opening read establishes the deadline from the run's own `created_at` and
 * carries no deadline itself, so a retried opening read cannot extend the hold.
 * Every interval read carries the deadline; a read that reaches it reports the
 * module's `deadline-reached` code, which is mapped here to the ceiling outcome
 * because the ceiling is the hold's own bound, not a broken read.
 *
 * #416: when `expectedPair` is supplied, a `success` conclusion is only `passed`
 * once the run's own name states exactly that pair. A name that does not is a
 * `failed` result with `refused: true` and the refusal text, so the recorder writes
 * the refusal as the run's one outcome and the gate job turns red; the E2E run's
 * own conclusion is untouched either way.
 */
export async function observeGateRun({ env = process.env, run = execute, wait = sleep, out = process.stdout,
  now = Date.now, runId, runUrl, ceilingMs = HOLD_CEILING_MS, intervalMs = OBSERVATION_INTERVAL_MS,
  expectedPair = null } = {}) {
  const id = observedRunId({ runId, runUrl });
  if (typeof env.GH_TOKEN !== 'string' || !env.GH_TOKEN) {
    throw new Error('A read-scoped AnyWear-E2E App token is required to observe the gate run');
  }
  const ghEnv = { ...process.env, GH_TOKEN: env.GH_TOKEN, GH_TELEMETRY: 'disabled' };
  let readUrl = firstText(runUrl, gateRunUrl(id));
  const readRun = ({ deadlineAtMs } = {}) => readCreatedRunById({
    read: async path => parseJson((await run('gh', ['api', path], { env: ghEnv, ...GH_OPTIONS })).stdout),
    repository: E2E_REPOSITORY,
    runId: id,
    runUrl: readUrl,
    label: 'the dispatched gate run',
    wait,
    log: line => out.write(`${line}\n`),
    now,
    requireSuccess: false,
    deadlineAtMs,
  });
  const startedAt = now();
  let current = await readRun();
  const deadline = holdDeadline(current?.created_at, startedAt, ceilingMs);
  const resolvedUrl = firstText(current?.html_url, runUrl, gateRunUrl(id));
  readUrl = resolvedUrl;
  out.write(`Observing gate run ${resolvedUrl}: interval ${intervalMs} ms, hold ceiling ${new Date(deadline).toISOString()}.\n`);
  for (;;) {
    if (current?.status === 'completed') {
      const conclusion = typeof current.conclusion === 'string' && current.conclusion !== '' ? current.conclusion : 'unknown';
      if (conclusion === 'success') {
        out.write(`The gate run ${resolvedUrl} concluded success.\n`);
        // #416: a green run is only this deployment's verdict when its name states
        // exactly the pair this deployment dispatched. A refusal is a `failed`
        // observation carrying the refusal text, never `unobserved` and never the
        // raw success: the run exists and concluded, it just does not name this pair.
        if (expectedPair !== null) {
          try {
            assertRunNamesPair({ display_title: current.display_title, run_url: resolvedUrl }, expectedPair);
          } catch (error) {
            if (!(error instanceof GateRunRefusal)) throw error;
            out.write(`${error.message}\n`);
            return { outcome: 'failed', run_id: id, run_url: resolvedUrl, conclusion,
              failed_jobs: [], refused: true, refusal: error.message,
              display_title: current.display_title };
          }
        }
        return { outcome: 'passed', run_id: id, run_url: resolvedUrl, conclusion, failed_jobs: [] };
      }
      const { jobs, note } = await failedJobNames({ run, ghEnv, runId: id });
      out.write(note === undefined
        ? `The gate run ${resolvedUrl} concluded ${conclusion}`
          + `; failed job(s): ${jobs.length > 0 ? jobs.join(', ') : 'none named'}.\n`
        : `The gate run ${resolvedUrl} concluded ${conclusion}; the job list could not be read (${note}),`
          + ' so no failed job is named.\n');
      return { outcome: 'failed', run_id: id, run_url: resolvedUrl, conclusion, failed_jobs: jobs,
        ...(note === undefined ? {} : { failed_jobs_note: note }) };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      out.write(`The ${ceilingMinutes(ceilingMs)}-minute hold ceiling was reached while the run was ${current?.status ?? 'unknown'}.\n`);
      return ceilingOutcome({ runId: id, runUrl: resolvedUrl, current, ceilingMs });
    }
    await wait(Math.min(intervalMs, remaining));
    try {
      current = await readRun({ deadlineAtMs: deadline });
    } catch (error) {
      if (error?.code === 'deadline-reached') {
        out.write(`The ${ceilingMinutes(ceilingMs)}-minute hold ceiling was reached before the run could be read again.\n`);
        return ceilingOutcome({ runId: id, runUrl: resolvedUrl, current, ceilingMs });
      }
      throw error;
    }
  }
}

/**
 * The one outcome line #338 records, for the step summary and the job log. The
 * cause is only ever what was observed: a conclusion when the run reached a
 * terminal state, the ceiling when the hold actually expired, the recorded
 * `reason` when the dispatch proves nothing was submitted, and — for
 * `unobserved` — the read failure plus the reads that were made and the dispatch
 * receipt. A failure to read is never reported as the ceiling and never as a
 * verdict the observation did not form.
 *
 * #416: a refused pair is its own line — the refusal text, verbatim — because it is
 * the operator-visible record of why this green run is not this deployment's
 * verdict. A passed or failed verdict names both commits when the pair is known:
 * `for Service <S> + agent <A>`. The agent-free wording (`for Service commit <S>`)
 * is kept for a run that names no agent.
 */
function outcomeTuple(result) {
  const service = typeof result.service_commit === 'string' && result.service_commit !== ''
    ? result.service_commit : undefined;
  const agent = typeof result.agent_commit === 'string' && result.agent_commit !== ''
    ? result.agent_commit : undefined;
  if (service !== undefined && agent !== undefined) return ` for Service ${service} + agent ${agent}`;
  if (service !== undefined) return ` for Service commit ${service}`;
  return '';
}

export function gateOutcomeLine(result) {
  if (result.refused === true) {
    return typeof result.refusal === 'string' && result.refusal !== ''
      ? result.refusal
      : 'Refusing the gate: the dispatched gate run name does not state the pair this deployment dispatched.';
  }
  const tuple = outcomeTuple(result);
  if (result.outcome === 'passed') {
    return `E2E gate passed: ${result.run_url} concluded ${result.conclusion}${tuple}.`;
  }
  const runUrl = typeof result.run_url === 'string' && result.run_url !== '' ? result.run_url : undefined;
  if (result.outcome === 'unobserved') {
    const cause = typeof result.read_cause === 'string' && result.read_cause !== ''
      ? result.read_cause : 'no read cause was recorded';
    const reads = Number.isSafeInteger(result.reads) && result.reads >= 0 ? result.reads : 0;
    const waitsMs = Number.isSafeInteger(result.waits_ms) && result.waits_ms >= 0 ? result.waits_ms : 0;
    const receipt = typeof result.receipt === 'string' && result.receipt !== ''
      ? result.receipt : 'no receipt was recorded';
    return `E2E gate unobserved: ${runUrl ?? 'the dispatched gate run'} could not be read (${cause})`
      + ` after ${reads} reads over ${waitsMs} ms of waits; dispatch receipt: ${receipt},`
      + ` so no gate verdict was recorded${tuple}.`;
  }
  const conclusion = typeof result.conclusion === 'string' && result.conclusion !== '' ? result.conclusion : undefined;
  if (conclusion !== undefined) {
    const failed = Array.isArray(result.failed_jobs) && result.failed_jobs.length > 0
      ? `; failed job(s): ${result.failed_jobs.join(', ')}`
      : (typeof result.failed_jobs_note === 'string' && result.failed_jobs_note !== ''
        ? `; failed job(s): none named (the job list could not be read: ${result.failed_jobs_note})` : '');
    return `E2E gate failed: ${runUrl ?? 'the dispatched gate run'} concluded`
      + ` ${conclusion}${tuple}${failed}.`;
  }
  if (result.ceiling === true) {
    return `E2E gate failed: ${runUrl ?? 'the dispatched gate run'} had not reached a`
      + ` terminal state when the ${ceilingMinutes(result.ceiling_ms ?? HOLD_CEILING_MS)}-minute hold ceiling`
      + ` was reached${tuple}.`;
  }
  const reason = typeof result.reason === 'string' && result.reason !== ''
    ? result.reason : 'the gate observation recorded no cause';
  const named = runUrl !== undefined && !reason.includes(runUrl) ? `${runUrl}: ` : '';
  return `E2E gate failed: ${named}${reason}${tuple}.`;
}

/**
 * Record exactly one outcome line. The step summary is the durable record and the
 * step output carries the verdict for the run. `unobserved` is an error annotation
 * because no verdict was formed and the step exits non-zero; the ceiling and the
 * unreadable job list are warnings on the step log, never errors, because the
 * deployment's own conclusion stands. #416: a refused pair is an error annotation
 * too — the gate job turned red on a run it will not accept — and its one line is
 * the refusal text.
 */
export async function recordGateOutcome({ env = process.env, result, out = process.stdout } = {}) {
  const line = gateOutcomeLine(result);
  const annotation = result.outcome === 'unobserved' || result.refused === true ? '::error::'
    : result.ceiling === true || typeof result.failed_jobs_note === 'string' ? '::warning::' : '';
  out.write(`${annotation}${line}\n`);
  if (typeof env.GITHUB_STEP_SUMMARY === 'string' && env.GITHUB_STEP_SUMMARY !== '') {
    await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  }
  if (typeof env.GITHUB_OUTPUT === 'string' && env.GITHUB_OUTPUT !== '') {
    await appendFile(env.GITHUB_OUTPUT, `outcome=${result.outcome}\n`);
  }
  return line;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await dispatchGateRun();
