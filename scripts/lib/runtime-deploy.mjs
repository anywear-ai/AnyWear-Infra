import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalDeployedTemplateHash,
  stableTaskDefinition,
  taskDefinitionContentHash,
  normaliseDeployedTemplate,
  agentRuntimeStackName,
} from '../../lib/contracts.mjs';
import { canonicalJson, parseJson, sha256, DIGEST, SHA } from './json-contract.mjs';
import {
  assertTerminalRuntime, describeStack, isStackAbsentError, runtimeExists, runtimeStack, terminalStackStatuses,
} from './one-writer.mjs';
import { synthStage } from './recovery-contract.mjs';
import { readRuntimeDeployValues, readRuntimeStageContract, runtimeBakeQueueUrls, runtimeEcsClusterName } from './runtime-stage-inputs.mjs';
import { runBakeGate } from './bake-gate.mjs';
// Issue #336: the failed bake's step-log record — one labelled line per failing
// signal, then the count summary the step throws.
import { bakeFailureLines, bakeFailureSummary } from './bake-failure.mjs';
import {
  boundedServiceEvents, DEPLOYMENT_READ_SEQUENCE_LIMIT, DEPLOYMENT_SETTLE_MAX_READS,
  DEPLOYMENT_SETTLE_POLL_SECONDS, DEPLOYMENT_SETTLE_SECONDS, ecsServiceObservation, isRefusal,
  observedAt, readServiceTasks, refusalEvidence, refusalLine, rolloutRefusalMessage, rolloutVerdict,
} from './ecs-rollout.mjs';
import { SELECTED_RELEASE_DIRECTORY } from './release-inputs.mjs';
import { BASE_STACK } from './deployment-contract.mjs';
import {
  SCHEMA_GATE_STAGE_AFTER_CARRY_FORWARD, SCHEMA_GATE_STAGE_BEFORE_MUTATION,
  SCHEMA_OWED_REFUSAL_REASONS, SchemaBoundaryError, runSchemaBoundaryGate,
} from './schema-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const RUNTIME_STACK = runtimeStack;
// Issue #415: the agent's compute stack. Its lifecycle is nested inside the
// Runtime stack's: created after it, deleted before it, and read through the
// deploy session because that is the role the agent stack is granted to.
export const AGENT_STACK = agentRuntimeStackName('beta');
// The disposable Egress stack. The migration preconditions read it to refuse a
// stopped Beta by name (issue #421 moved that read here from the operation script).
const EGRESS_STACK = 'AnyWearEgressStack-beta';
// Issue #421: the event name of the one line a deploy run writes when the boundary
// read refused with an owed minimum and nothing else, before it launches the
// release's own `dist/migrate.js`. It names what the carry-forward will apply.
export const SCHEMA_CARRY_FORWARD_EVENT = 'schema-carry-forward';

/**
 * Read one stack through the operation's deploy session.
 *
 * The agent stack is granted to `beta-infra-deploy-role` only, so its read is a
 * deploy-session read. Absence is the same documented `ValidationError` the
 * runtime-session reader accepts; every other failure is rethrown.
 */
export async function deployStackRead(io, stackName) {
  try {
    const response = await io.awsAs('deploy', ['cloudformation', 'describe-stacks', '--stack-name', stackName]);
    const stacks = response?.Stacks;
    if (!Array.isArray(stacks)) throw new Error(`DescribeStacks returned no stack list for ${stackName}`);
    if (stacks.length > 1) throw new Error(`DescribeStacks returned multiple stacks for ${stackName}`);
    if (stacks.length === 0) {
      throw new Error(`DescribeStacks returned no stack for ${stackName} without an absence error`);
    }
    return stacks[0];
  } catch (error) {
    if (isStackAbsentError(error, stackName)) return undefined;
    throw error;
  }
}
// The five template parameters a `deploy-runtime` passes. The first two identify
// the release, the retained sizing profile comes from the live stack (the reviewed
// default applies only when the stack has never carried it), and the final pair
// comes from the reviewed stage contract.
export const RUNTIME_DEPLOY_PARAMETER_KEYS = Object.freeze([
  'ServiceImageDigest', 'ServiceCommitSha', 'BetaApiSizingProfile',
  'VlmConfigArn', 'CloudFrontPrefixListId',
]);
const SIZING_PROFILES = Object.freeze(['s1', 's2-api']);
const CHANGE_SET_NAME = /^[A-Za-z][-A-Za-z0-9]{0,127}$/;
// The two ECS services the Runtime stack runs. Exported because the read-only
// `state` entry observes the same two, and a second copy of the list there would
// be a silent way for the two surfaces to disagree (#316).
export const RUNTIME_SERVICE_NAMES = Object.freeze(['beta-anywear-api', 'beta-anywear-worker']);
const SERVICE_NAMES = RUNTIME_SERVICE_NAMES;
// The deploy step log's event name for the ECS identity proof's verdict (#221).
export const ECS_IDENTITY_EVENT = 'beta-anywear-ecs-identity';
// Issue #316: the event name of the one structured line a refused steady-state
// proof writes before it throws. A success writes the identity line above; a
// refusal writes this one, so "no line" no longer means both "refused" and "never
// reached".
export const ECS_STEADY_STATE_EVENT = 'beta-anywear-ecs-steady-state-unmet';
// Issue #254: the Base stack's API-origin parameter and the DNS-name guard the
// parameter itself carries. A value outside this pattern never reaches a write.
const API_ORIGIN_PARAMETER = 'ApiOriginDomainName';
const API_ORIGIN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const BOOTSTRAP_PARAMETER = 'ParameterKey=BootstrapVersion,UsePreviousValue=true';
// Issue #195: the declared template normalisation (`normaliseDeployedTemplate` in
// `lib/contracts.mjs`) drops the `CDKMetadata` resource and its condition before
// the deployed template is hashed, because they are CDK diagnostic metadata, not
// infrastructure. The change-set classification applies the same declaration: an
// `AWS::CDK::Metadata` change is evidence, never a stack change, a delta or a
// replacement. Every other resource is reported as a real change.
export const DECLARED_DIAGNOSTIC_RESOURCE_TYPES = Object.freeze(['AWS::CDK::Metadata']);
export const DECLARED_DIAGNOSTIC_EXCLUSION = 'declared CDK diagnostic metadata';

export function runtimeChangeSetName(env) {
  const name = `anywear-runtime-${env.GITHUB_RUN_ID}`;
  if (!CHANGE_SET_NAME.test(name)) throw new Error('Invalid Runtime change-set name');
  return name;
}

/**
 * Resolve the five deploy parameters. The live stack's retained sizing profile
 * wins; the reviewed default applies only when the stack never carried it. Release
 * identity values are validated before they reach a template.
 */
export function runtimeDeployParameters({ liveParameters = [], deployValues, release }) {
  if (!Array.isArray(liveParameters)) throw new Error('Invalid live Runtime parameters');
  if (!release || typeof release !== 'object') throw new Error('A sealed artifact identity is required');
  if (!SHA.test(release.serviceCommit ?? '')) throw new Error('Invalid release Service commit');
  if (!DIGEST.test(release.imageDigest ?? '')) throw new Error('Invalid release image digest');
  if (!deployValues || typeof deployValues !== 'object') throw new Error('The Runtime deploy inputs were not read');
  const live = new Map();
  for (const entry of liveParameters) {
    if (typeof entry?.ParameterKey !== 'string' || typeof entry.ParameterValue !== 'string') {
      throw new Error('Invalid live Runtime parameter');
    }
    live.set(entry.ParameterKey, entry.ParameterValue);
  }
  const profile = live.get('BetaApiSizingProfile') ?? 's1';
  if (!SIZING_PROFILES.includes(profile)) throw new Error(`Unreviewed retained Beta sizing profile ${profile}`);
  return Object.freeze({
    ServiceImageDigest: release.imageDigest,
    ServiceCommitSha: release.serviceCommit,
    BetaApiSizingProfile: profile,
    VlmConfigArn: deployValues.VlmConfigArn,
    CloudFrontPrefixListId: deployValues.CloudFrontPrefixListId,
  });
}

/** The exact CDK deploy arguments for the Runtime change set. */
export function runtimeCdkDeployArguments({ parameters, changeSetName, retentionProtection }) {
  const keys = Object.keys(parameters).sort();
  if (canonicalJson(keys) !== canonicalJson([...RUNTIME_DEPLOY_PARAMETER_KEYS].sort())) {
    throw new Error('The Runtime deploy must pass exactly the five reviewed parameters');
  }
  if (!CHANGE_SET_NAME.test(changeSetName ?? '')) throw new Error('Invalid Runtime change-set name');
  // The CDK CLI declares `--parameters` as an `array` option with `nargs: 1` and
  // documents the `STACK:KEY=VALUE` form, so one flag consumes exactly one value.
  // Prefixing five bare values with a single `--parameters` (the #195 form) kept
  // only the first and let `--previous-parameters` (default true) silently retain
  // the other four: the 2026-10-23 compatible dispatch advanced
  // `ServiceImageDigest` while `ServiceCommitSha` stayed on the previous release.
  // One stack-qualified flag per parameter plus `--previous-parameters=false`
  // makes a dropped parameter fail the deploy instead of inheriting a stale value.
  return ['cdk', 'deploy', RUNTIME_STACK, '--exclusively', '--require-approval', 'never', '--no-execute',
    '--change-set-name', changeSetName,
    '-c', 'deployScope=runtime', '-c', 'stage=beta',
    '-c', `ecrImageRetention=${retentionProtection}`,
    '--previous-parameters=false',
    ...RUNTIME_DEPLOY_PARAMETER_KEYS.flatMap((key) =>
      ['--parameters', `${RUNTIME_STACK}:${key}=${parameters[key]}`])];
}

/**
 * Classify a CloudFormation change set as the AC 4 evidence.
 *
 * A converged stack has no update to make. CloudFormation may answer that with an
 * empty change set, with a `FAILED` set whose reason is "didn't contain changes",
 * or with no change set at all (the CDK CLI short-circuits); all three are
 * `converged: true`. Any Add/Remove/Modify is a delta the caller must judge,
 * except a change to an `AWS::CDK::Metadata` resource: that resource is the
 * declared diagnostic metadata the template normalisation drops, so it is kept in
 * `diagnostic_changes` as evidence and never counts as a real delta or
 * replacement.
 */
export function classifyChangeSet(changeSet) {
  if (changeSet === undefined || changeSet === null) {
    return Object.freeze({ converged: true, status: 'absent', executionStatus: 'absent', reason: 'no change set',
      changes: [], resource_changes: [], diagnostic_changes: [], replacement: false });
  }
  const status = String(changeSet.Status ?? 'unknown');
  const executionStatus = String(changeSet.ExecutionStatus ?? 'unknown');
  const reason = String(changeSet.StatusReason ?? '');
  const changes = (changeSet.Changes ?? []).map((row) => {
    const resourceType = row?.ResourceChange?.ResourceType ?? 'unavailable';
    return {
      action: String(row?.Type ?? 'unknown'),
      logical_id: row?.ResourceChange?.LogicalResourceId ?? 'unavailable',
      resource_type: resourceType,
      action_type: String(row?.ResourceChange?.Action ?? row?.Type ?? 'unknown'),
      replacement: row?.ResourceChange?.Replacement ?? 'False',
      ...(DECLARED_DIAGNOSTIC_RESOURCE_TYPES.includes(resourceType)
        ? { declared_diagnostic: true, excluded: DECLARED_DIAGNOSTIC_EXCLUSION } : {}),
    };
  });
  const resourceChanges = changes.filter((change) => change.declared_diagnostic !== true);
  const diagnosticChanges = changes.filter((change) => change.declared_diagnostic === true);
  const noChanges = /didn'?t contain changes|did not contain changes/i.test(reason);
  const failed = status === 'FAILED' && !noChanges;
  // A set whose only changes are declared diagnostics is converged: the
  // normalised templates are equal, so the CDKMetadata payload is not a stack
  // change and never a reason to refuse. The diagnostic rows stay visible in the
  // returned classification for the run log.
  const converged = !failed && (noChanges || resourceChanges.length === 0);
  return Object.freeze({
    converged, failed, status, execution_status: executionStatus, reason, changes,
    resource_changes: resourceChanges, diagnostic_changes: diagnosticChanges,
    replacement: resourceChanges.some((change) => change.replacement === 'True' || change.replacement === 'Conditional'),
  });
}

async function describeChangeSet(io, stack, changeSetName) {
  try {
    return await io.awsAs('deploy', ['cloudformation', 'describe-change-set', '--stack-name', stack,
      '--change-set-name', changeSetName]);
  } catch (error) {
    const text = [error?.stderr, error?.message].filter((value) => typeof value === 'string').join('\n');
    if (/does not exist|ChangeSetNotFound/i.test(text)) return undefined;
    throw error;
  }
}

// The deploy session describes, executes or deletes this run's change set and
// nothing else (#195). Both the converged no-op and the fail-closed delta leave no
// AVAILABLE change set behind; the thrown classification names the delta, so no
// later describe of a deleted set is required.
async function deleteChangeSet(io, stack, changeSetName) {
  await io.awsAs('deploy', ['cloudformation', 'delete-change-set', '--stack-name', stack,
    '--change-set-name', changeSetName]);
}

async function waitForTerminalStack(io, stack, { timeoutMs = 3_600_000, intervalMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const observed = await describeStack(io, stack);
    const status = observed?.StackStatus ?? 'unavailable';
    if (terminalStackStatuses.has(status)) return observed;
    if (/ROLLBACK|FAILED/i.test(status)) throw new Error(`The Runtime stack update ended in ${status}`);
    if (Date.now() + intervalMs > deadline) throw new Error(`The Runtime stack did not become terminal; observed ${status}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Synthesize the Runtime template from the one Infra app. */
export async function synthesizeRuntimeTemplate(env) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'anywear-runtime-identity-'));
  try {
    synthStage({ repository: ROOT, directory, stage: 'beta', deployScope: 'runtime',
      inputs: { ecrImageRetention: env.INFRA_RETENTION_PROTECTION === 'true' } });
    const file = path.join(directory, `${RUNTIME_STACK}.template.json`);
    const template = JSON.parse(await readFile(file, 'utf8'));
    return { template, raw_sha256: sha256(canonicalJson(template)), normalised_sha256: canonicalDeployedTemplateHash(template) };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/**
 * Write the one refusal line and throw the one sentence a refused steady-state
 * proof leaves behind (#316). The line carries the platform facts the separate
 * read-only investigation had to assemble an hour after the two incidents; the
 * sentence repeats only the decidable part. Both are step-log lines, not a record
 * (#207, ADR-0030 §1).
 *
 * The task attribution is best effort: it needs `list-tasks` and `describe-tasks`,
 * which this operation's runtime session already performs, but a failure there
 * must not mask the refusal it was gathered for. An unreadable attribution leaves
 * `tasks` empty; the condition, the deployments and the read times still ship.
 */
async function refuseEcsSteadyState(io, cluster, { serviceName, verdict, observation, rawService,
  readAt, windowSeconds, pollCount, readSequence }) {
  let tasks = [];
  try {
    tasks = await readServiceTasks((args) => io.aws(args), cluster, serviceName);
  } catch {
    tasks = [];
  }
  const evidence = refusalEvidence({
    serviceName, condition: verdict.condition, verdict, readAtMs: readAt, windowSeconds, pollCount,
    deployments: observation.deployments, events: boundedServiceEvents(rawService), tasks, readSequence,
  });
  process.stdout.write(`${refusalLine(evidence)}\n`);
  throw new Error(rolloutRefusalMessage({ serviceName, condition: verdict.condition,
    deployments: evidence.deployments, readAtMs: readAt, ageSeconds: verdict.deployment.age_seconds }));
}

/**
 * The ECS steady-state proof (#316). It polls `DescribeServices` for both Runtime
 * services on the injected clock until the shared verdict reports `settled`, and it
 * refuses as soon as a service is `failed`, `stalled`, `foreign` or `unusable`.
 *
 * The settle window is measured from the unsettled deployment's own `createdAt`, so
 * a rollout that ECS is still writing is waited for instead of failed, and a
 * rollout that never completes is refused at the same stated age. The proof waits
 * on the composite verdict — the deployment half *and* the count half — which is
 * what absorbs the rolling replacement overlap where ECS runs the old and the new
 * task together; the bake judges only the deployment half afterwards.
 *
 * Reads are bounded by `DEPLOYMENT_SETTLE_MAX_READS`, so a poll that starts late in
 * a deployment's life still ends; a mid-poll AWS error fails closed with the number
 * of reads it had taken. The task-definition identity checks run only after the
 * services settle, exactly as before: the window never covers image identity.
 */
async function observeEcsIdentities(io, release, cluster, {
  windowSeconds = DEPLOYMENT_SETTLE_SECONDS, pollSeconds = DEPLOYMENT_SETTLE_POLL_SECONDS } = {}) {
  const firstReadAt = io.now();
  const readSequence = [];
  let pollCount = 0;
  let rows = new Map();
  let observations = [];
  let verdicts = [];
  for (;;) {
    const readAt = io.now();
    pollCount += 1;
    let response;
    try {
      response = await io.aws(['ecs', 'describe-services', '--cluster', cluster, '--services', ...SERVICE_NAMES]);
    } catch (error) {
      throw new Error(`The Runtime ECS steady-state read failed after ${pollCount} read${pollCount === 1 ? '' : 's'}: ${error?.message ?? 'unknown error'}`, { cause: error });
    }
    const services = response.services;
    if (!Array.isArray(services) || services.length !== SERVICE_NAMES.length) {
      throw new Error('The Runtime ECS services are not both deployed');
    }
    rows = new Map();
    for (const service of services) {
      if (SERVICE_NAMES.includes(service?.serviceName)) rows.set(service.serviceName, service);
    }
    for (const serviceName of SERVICE_NAMES) {
      if (!rows.has(serviceName)) throw new Error(`The Runtime ECS ${serviceName} identity is missing`);
    }
    observations = SERVICE_NAMES.map((serviceName) => ecsServiceObservation(rows.get(serviceName)));
    verdicts = observations.map((observation) => rolloutVerdict(observation, { nowMs: readAt, windowSeconds }));
    const unsettled = verdicts.find((verdict) => verdict.verdict !== 'settled') ?? null;
    readSequence.push({ read_at: observedAt(readAt), verdict: unsettled?.verdict ?? 'settled',
      primary_deployment_id: unsettled?.deployment?.primary_deployment_id ?? null,
      rollout_states: Object.fromEntries(verdicts.map((verdict) => [verdict.service_name, verdict.deployment.rollout_state])) });
    while (readSequence.length > DEPLOYMENT_READ_SEQUENCE_LIMIT) readSequence.shift();
    const refusal = verdicts.find(isRefusal);
    if (refusal) {
      await refuseEcsSteadyState(io, cluster, { serviceName: refusal.service_name, verdict: refusal,
        observation: observations[verdicts.indexOf(refusal)], rawService: rows.get(refusal.service_name),
        readAt, windowSeconds, pollCount, readSequence });
    }
    if (unsettled === null) break;
    if (pollCount >= DEPLOYMENT_SETTLE_MAX_READS) {
      // The window's last read is inclusive: a rollout still unsettled here has had
      // all the time the recorded window allows, so the refusal names it stalled.
      const stalled = { ...unsettled, verdict: 'stalled', condition: 'rollout-stalled',
        deployment: { ...unsettled.deployment, condition: 'rollout-stalled' } };
      await refuseEcsSteadyState(io, cluster, { serviceName: stalled.service_name, verdict: stalled,
        observation: observations[verdicts.indexOf(unsettled)], rawService: rows.get(stalled.service_name),
        readAt, windowSeconds, pollCount, readSequence });
    }
    await io.sleep(pollSeconds * 1000);
  }

  const settledAt = io.now();
  const observed = {};
  for (const observation of observations) {
    const service = rows.get(observation.service_name);
    const definition = (await io.aws(['ecs', 'describe-task-definition', '--task-definition', observation.task_definition])).taskDefinition;
    const contentHash = taskDefinitionContentHash(definition);
    const image = stableTaskDefinition(definition).container.image;
    if (typeof image !== 'string' || !image.includes(release.imageDigest)) {
      throw new Error(`The deploys task definition for ${observation.service_name} does not carry the deployed image digest`);
    }
    observed[observation.service_name] = {
      service_arn: service.serviceArn,
      task_definition_arn: observation.task_definition,
      task_definition_sha256: contentHash,
      task_definition_image: image,
      release_image_digest: release.imageDigest,
    };
  }
  // The bake keys its samples by purpose (`api`/`worker`), so the settled deployment
  // ids are published under those keys rather than by the service names; the purpose
  // is the service name's own suffix.
  const primaryDeploymentIds = {};
  for (const verdict of verdicts) {
    primaryDeploymentIds[verdict.service_name.split('-').at(-1)] = verdict.deployment.primary_deployment_id;
  }
  return {
    services: observed,
    primaryDeploymentIds: Object.freeze(primaryDeploymentIds),
    settle: Object.freeze({
      window_seconds: windowSeconds,
      poll_seconds: pollSeconds,
      reads: pollCount,
      first_read_at: observedAt(firstReadAt),
      settled_at: observedAt(settledAt),
      waited_seconds: Math.max(0, Math.round((settledAt - firstReadAt) / 1000)),
    }),
  };
}

/**
 * Read `/health` under the deployed endpoint and return the minimum Client
 * version floor. Identity mismatches fail immediately; a transient unavailable
 * endpoint is retried within a bounded window.
 */
export async function readRuntimeHealth(apiBaseUrl, release, { fetchImpl = fetch, sleep, timeoutMs = 600_000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  if (typeof apiBaseUrl !== 'string' || !/^https:\/\//.test(apiBaseUrl)) throw new Error('Invalid deployed API endpoint');
  const wait = sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = Date.now() + timeoutMs;
  let unavailability = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`${apiBaseUrl}/health`, { signal: AbortSignal.timeout(15_000) });
      const body = await response.json();
      if (!response.ok || body?.status !== 'ok') {
        unavailability = `HTTP ${response.status} status ${body?.status ?? 'unavailable'}`;
      } else {
        if (body.service_commit !== release.serviceCommit) {
          throw new Error(`The deployed /health commit ${body.service_commit ?? 'absent'} differs from the release ${release.serviceCommit}`);
        }
        if (body.image_digest !== release.imageDigest) {
          throw new Error(`The deployed /health image digest ${body.image_digest ?? 'absent'} differs from the release ${release.imageDigest}`);
        }
        const floor = body.minimum_client_version;
        if (!Number.isSafeInteger(floor) || floor < 0) {
          throw new Error('The deployed /health minimum client version is not a non-negative safe integer');
        }
        return floor;
      }
    } catch (error) {
      if (/differs from the release|minimum client version/.test(error.message)) throw error;
      unavailability = error.message;
    }
    if (Date.now() + 10_000 > deadline) break;
    await wait(10_000);
  }
  throw new Error(`The deployed /health did not identify the release: ${unavailability}`);
}

/**
 * The deployed identity a `deploy-runtime` proved: the read-back parameter pair,
 * the normalised template hash and the `/health` floor. It is a return value for
 * the caller and the run log, never a record (#207).
 */
export function deployedIdentity({ release, minimumClientVersion, templateSha256 }) {
  return Object.freeze({
    service_sha: release.serviceCommit,
    image_digest: release.imageDigest,
    minimum_client_version: minimumClientVersion,
    template_sha256: templateSha256,
  });
}

/** Resolve the deployed parameters as a plain map for the retain/compare checks. */
export function deployedParameterMap(stack) {
  const map = new Map();
  for (const entry of stack?.Parameters ?? []) {
    if (typeof entry?.ParameterKey === 'string') map.set(entry.ParameterKey, entry.ParameterValue);
  }
  return map;
}

/** The pinned revision the live Runtime stack carries, when both halves are valid. */
export function runtimePinnedRevision(stack) {
  const parameters = deployedParameterMap(stack);
  const serviceCommit = parameters.get('ServiceCommitSha');
  const imageDigest = parameters.get('ServiceImageDigest');
  if (typeof serviceCommit !== 'string' || !SHA.test(serviceCommit)
    || typeof imageDigest !== 'string' || !DIGEST.test(imageDigest)) return undefined;
  return { serviceCommit, imageDigest };
}

/** The exact `cloudformation update-stack` the deploy session may issue (#254). */
export function apiOriginUpdateArguments(origin) {
  if (typeof origin !== 'string' || !API_ORIGIN.test(origin)) throw new Error('Invalid API origin DNS name');
  return ['cloudformation', 'update-stack', '--stack-name', BASE_STACK, '--use-previous-template',
    '--parameters', BOOTSTRAP_PARAMETER, `ParameterKey=${API_ORIGIN_PARAMETER},ParameterValue=${origin}`,
    '--capabilities', 'CAPABILITY_NAMED_IAM'];
}

/**
 * The Beta edge repair (#254). The Runtime stack publishes the load balancer the
 * Base distribution must point at as `ApiLoadBalancerDnsName`. When the Base
 * stack's recorded `ApiOriginDomainName` already equals it, this writes nothing
 * and logs nothing, so a release deploy on a running Beta keeps the Base stack's
 * `LastUpdatedTime`. Otherwise it issues exactly one `update-stack` that reuses
 * the deployed template and changes only that parameter, then polls
 * `describe-stacks` until `UPDATE_COMPLETE`.
 *
 * The poll cannot accept the pre-update terminal read: both the old and the new
 * state are `UPDATE_COMPLETE`, so it requires the `LastUpdatedTime` read before
 * the update to have moved. Any `ROLLBACK`/`FAILED` status, an absent or
 * unreadable post-update stack, the deadline, or a failed `update-stack` call
 * ends the run before `/health` is read, naming the edge. The accepted write is
 * recorded as a landed change before the poll, so a poll failure still leaves the
 * Base stack in the failed-run summary.
 */
export async function repairApiOrigin(io, runtime, { timeoutMs = 900_000, intervalMs = 15_000 } = {}) {
  const origin = (runtime?.Outputs ?? []).find((output) => output.OutputKey === 'ApiLoadBalancerDnsName')
    ?.OutputValue;
  if (typeof origin !== 'string' || !API_ORIGIN.test(origin)) {
    throw new Error(`deploy-runtime requires the ${RUNTIME_STACK} ApiLoadBalancerDnsName output before it can repair the Beta edge origin`);
  }
  const base = await describeStack(io, BASE_STACK);
  if (!base) {
    throw new Error(`deploy-runtime cannot repair the Beta edge origin: ${BASE_STACK} is absent`);
  }
  const parameter = (base.Parameters ?? []).find((entry) => entry?.ParameterKey === API_ORIGIN_PARAMETER);
  if (!parameter) {
    throw new Error(`${BASE_STACK} does not declare the ${API_ORIGIN_PARAMETER} parameter, so the Beta edge origin cannot be written; one deploy-platform installs it`);
  }
  const recorded = parameter.ParameterValue;
  if (recorded === origin) return { changed: false, origin };
  const before = base.LastUpdatedTime;
  try {
    await io.awsAs('deploy', apiOriginUpdateArguments(origin));
  } catch (error) {
    throw new Error(`The Beta edge origin was not written: cloudformation update-stack failed on ${BASE_STACK} (${API_ORIGIN_PARAMETER}); /health was not read and the public endpoint still points at ${recorded || 'no recorded origin'}`, { cause: error });
  }
  // The update call was accepted, so CloudFormation has started a Base-stack
  // update: record the landed change before the poll, the way the Runtime change
  // set is recorded at execute-change-set acceptance. A poll failure below then
  // still leaves the failed-run summary naming the Base stack.
  io.markChanged(BASE_STACK);
  const deadline = io.now() + timeoutMs;
  for (;;) {
    let observed;
    try {
      observed = await describeStack(io, BASE_STACK);
    } catch (error) {
      throw new Error(`The Beta edge origin was not verified: ${API_ORIGIN_PARAMETER} was set to ${origin} but reading ${BASE_STACK} failed (${error?.message ?? 'unknown error'}); /health was not read`, { cause: error });
    }
    if (!observed) {
      throw new Error(`The Beta edge origin was not verified: ${API_ORIGIN_PARAMETER} was set to ${origin} but ${BASE_STACK} is absent after the origin write; /health was not read`);
    }
    const status = observed.StackStatus ?? 'unavailable';
    if (/ROLLBACK|FAILED/i.test(status)) {
      throw new Error(`The Beta edge origin was not written: ${BASE_STACK}'s ${API_ORIGIN_PARAMETER} update to ${origin} ended in ${status}; /health was not read`);
    }
    // Only the update this run issued is accepted: the pre-update read is
    // terminal with the same status, so its timestamp must have moved.
    if (terminalStackStatuses.has(status) && observed.LastUpdatedTime !== before) break;
    if (io.now() + intervalMs > deadline) {
      throw new Error(`The Beta edge origin was not written: ${BASE_STACK} did not reach UPDATE_COMPLETE after setting ${API_ORIGIN_PARAMETER} to ${origin}; observed ${status}; /health was not read`);
    }
    await io.sleep(intervalMs);
  }
  process.stdout.write(`api_origin_repointed ${recorded} -> ${origin}\n`);
  return { changed: true, origin };
}

/**
 * Run one release's own forward migration as one `beta-anywear-migrate` one-shot.
 *
 * This is the whole body of the standalone `migrate` operation and the delivery
 * path's schema carry-forward (#421). It lives in this module because the
 * carry-forward runs inside `deployRuntime`; importing `runtime-operation.mjs` from
 * here would be circular. The stack reads are refusals, not image selection: they
 * stop a stopped or racing environment by name before the task is registered,
 * instead of letting the container fail at the image pull minutes later.
 *
 * The preconditions, their order, the identity line and the launch are exactly the
 * pre-#421 `migrate` branch's, so `test/scripts/runtime-operation.test.mjs` keeps
 * proving them unchanged. `onLaunch` is called once, immediately before the
 * one-shot is registered, so a caller can tell a launch that failed from a refusal
 * that never launched — the failed-run summary must not claim a task ran when a
 * stack precondition refused first.
 */
export async function runReleaseMigration({ io, release, onLaunch }) {
  if (!release || typeof release !== 'object') {
    throw new Error('migrate requires the explicit Service release tag');
  }
  const platform = await describeStack(io, BASE_STACK);
  if (!terminalStackStatuses.has(platform?.StackStatus)) {
    throw new Error(`migrate requires a terminal ${BASE_STACK}; observed ${platform?.StackStatus ?? 'unavailable'}`);
  }
  // Beta's Egress stack is on by default. An absent read is the stopped
  // environment: the migration neither creates nor deletes it, and names Beta's
  // start sequence as the remedy.
  const egress = await describeStack(io, EGRESS_STACK);
  if (egress?.StackName !== EGRESS_STACK) {
    throw new Error(`migrate requires ${EGRESS_STACK}; Beta is stopped, run its start sequence`);
  }
  if (!terminalStackStatuses.has(egress.StackStatus)) {
    throw new Error(`migrate requires a terminal ${EGRESS_STACK}; observed ${egress.StackStatus ?? 'unavailable'}`);
  }
  // The migration does not need the Runtime stack, so an absent one proceeds; a
  // present one mid-update is refused rather than raced, because a schema changing
  // under the run is not a schema it can migrate.
  const runtime = await describeStack(io, RUNTIME_STACK);
  if (runtimeExists(runtime)) assertTerminalRuntime(runtime, 'migrate');
  // Issue #415: the agent stack's lifecycle is nested inside the Runtime stack's.
  // The migration does not need the agent stack, so an absent one is normal; a
  // present one mid-update is refused rather than raced, because the schema under
  // it is changing and a migration must not cross that.
  const agent = await describeStack(io, AGENT_STACK);
  if (agent?.StackName === AGENT_STACK && !terminalStackStatuses.has(agent.StackStatus)) {
    throw new Error(`migrate requires a terminal ${AGENT_STACK}; observed ${agent.StackStatus}`);
  }
  // The step log states the identity the run proves: tag, Service commit and the
  // digest the release tag resolved to in this run.
  process.stdout.write(`migrate runs Service release ${release.releaseTag}@${release.serviceCommit} `
    + `from image ${release.imageDigest}\n`);
  if (typeof onLaunch === 'function') onLaunch();
  await io.oneShot('migrate', { digest: release.imageDigest, commit: release.serviceCommit });
}

/**
 * The schema carry-forward predicate (#421), and the only place it is decided.
 *
 * All four conditions must hold: this operation is `deploy-runtime`; the entry
 * event is the Service deploy chain's `deploy`; the boundary read refused with the
 * gate's named error; and every violation is an owed-minimum reason while the
 * sealed asset validated. The owed violations imply the rest — a recorded version
 * exists, every shared journal index matched, the applied journal is not longer
 * than the release's, and the applied version is below the release minimum — so the
 * only writes the admitted migration can make move the recorded version up to this
 * release's value. A manual dispatch, a divergence, an ahead database, an unproven
 * journal, an invalid asset and every reader failure fail this predicate, so they
 * launch no task.
 */
export function schemaCarryForwardAdmitted(error, env = {}) {
  if (env.INFRA_OPERATION !== 'deploy-runtime' || env.DELIVERY_TRIGGER !== 'deploy') return false;
  if (!(error instanceof SchemaBoundaryError)) return false;
  if (error.evidence?.asset_valid !== true) return false;
  const violations = error.violations;
  return Array.isArray(violations) && violations.length > 0
    && violations.every((entry) => SCHEMA_OWED_REFUSAL_REASONS.includes(entry.reason));
}

// Issue #421: one step-summary line for a carried-forward run that ended before
// synthesis. It states only what this run knows: the migration task ran — or, when
// the shared helper refused on a stack precondition, that it never launched — that
// the applied journal may have advanced, and that no change set exists. The
// follow-up is the task's own log stream, which is where the migration printed its
// result; the task id is only in that stream's name, so the line names the stream.
async function appendCarryForwardSummary(env, { launched, release }) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const identity = `${release.releaseTag}@${release.serviceCommit}`;
  const line = launched
    ? `The beta-anywear-migrate task ran in this run for Service release ${identity}, so the applied journal may have advanced; no change set exists. Follow up from the task's own beta-anywear-migrate/OneShot/<task-id> stream.`
    : `The schema carry-forward refused before any beta-anywear-migrate task was registered for Service release ${identity}, so this run migrated nothing; no change set exists.`;
  await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

/** `deploy-runtime`: one converged-or-additive mutation, judged and baked in place. */
export async function deployRuntime({ io, env, release,
  synthesize = synthesizeRuntimeTemplate, health = readRuntimeHealth, bake = runBakeGate,
  schemaGate = runSchemaBoundaryGate, releaseMigration = runReleaseMigration }) {
  const base = await describeStack(io, BASE_STACK);
  if (!terminalStackStatuses.has(base?.StackStatus)) {
    throw new Error(`deploy-runtime requires a terminal Base stack; observed ${base?.StackStatus ?? 'unavailable'}`);
  }
  const runtime = await describeStack(io, RUNTIME_STACK);
  const stackExists = runtimeExists(runtime);
  if (stackExists && !terminalStackStatuses.has(runtime.StackStatus)) {
    throw new Error(`deploy-runtime requires a terminal Runtime stack; observed ${runtime.StackStatus}`);
  }
  const deployed = deployedParameterMap(runtime);
  const deployedRevision = runtimePinnedRevision(runtime);

  const deployValues = await readRuntimeDeployValues(io);
  // The bake's queue URLs and ECS cluster are contract values from the same
  // reviewed 39-name read; they are never account/region literals or guessed queue
  // names. Both fail closed here, before the change set exists, if the contract
  // value is missing or malformed.
  const contract = await readRuntimeStageContract(io);
  const inputs = contract.inputs;
  const cluster = runtimeEcsClusterName(contract.values);
  const queueUrls = runtimeBakeQueueUrls(contract.values);
  const parameters = runtimeDeployParameters({ liveParameters: runtime?.Parameters ?? [], deployValues, release });
  // Issue #194: the schema-boundary gate runs after the stage-contract read and
  // parameter resolution and before synthesis, the change set or any other
  // mutation. A SchemaBoundaryError propagates: nothing after this line runs.
  // Issue #421: on the Service deploy chain's `delivery_trigger=deploy`, the one
  // refusal a migration repairs — an owed minimum and nothing else — is carried
  // forward inside this same run. Every other refusal and every manual dispatch
  // rethrows here and launches no task.
  const gateRequest = { io, env, deployedRevision,
    release: { releaseTag: release.releaseTag, serviceCommit: release.serviceCommit,
      imageDigest: release.imageDigest },
    directory: SELECTED_RELEASE_DIRECTORY };
  let refused;
  try {
    await schemaGate({ ...gateRequest, stage: SCHEMA_GATE_STAGE_BEFORE_MUTATION });
  } catch (error) {
    if (!schemaCarryForwardAdmitted(error, env)) throw error;
    refused = error;
  }
  if (refused) {
    // 1. The refusal this run carries is a run fact: print it before the event
    //    line, so the log records what was owed and why it was admissible.
    process.stdout.write(`${refused.message}\n`);
    const owedMigrations = [...(refused.evidence?.owed_migrations ?? [])];
    // 2. One named line stating what the carry-forward is about to apply.
    process.stdout.write(`${JSON.stringify({ gate: SCHEMA_CARRY_FORWARD_EVENT,
      release: { tag: release.releaseTag, service_commit: release.serviceCommit },
      image_digest: release.imageDigest, owed_migrations: owedMigrations })}\n`);
    // 3. The release's own `dist/migrate.js`, as one `beta-anywear-migrate`
    //    one-shot under the same preconditions, command and task role the
    //    standalone `migrate` operation uses.
    let launched = false;
    try {
      await releaseMigration({
        io,
        release: { releaseTag: release.releaseTag, serviceCommit: release.serviceCommit,
          imageDigest: release.imageDigest },
        onLaunch: () => { launched = true; },
      });
    } catch (error) {
      await appendCarryForwardSummary(env, { launched, release });
      throw error;
    }
    // 4. Re-read the boundary through the same gate with the after-carry-forward
    //    stage. Synthesis runs only on a `compatible` re-read, so a journal that
    //    still refuses ends the run here, before any change set.
    try {
      await schemaGate({ ...gateRequest, stage: SCHEMA_GATE_STAGE_AFTER_CARRY_FORWARD });
    } catch (error) {
      await appendCarryForwardSummary(env, { launched, release });
      throw error;
    }
  }
  await synthesize(env);

  const changeSetName = runtimeChangeSetName(env);
  await io.deployRuntimeChangeSet({
    parameters, changeSetName,
    args: runtimeCdkDeployArguments({ parameters, changeSetName,
      retentionProtection: env.INFRA_RETENTION_PROTECTION }),
  });
  const changeSet = await describeChangeSet(io, RUNTIME_STACK, changeSetName);
  const classification = classifyChangeSet(changeSet);

  if (classification.converged) {
    // The reviewed converged no-op: nothing executes, and the read-back below
    // still proves the deployed identity. A declared diagnostic delta (the
    // CDKMetadata Analytics payload) is not a stack change.
    if (changeSet !== undefined) {
      await deleteChangeSet(io, RUNTIME_STACK, changeSetName);
    }
  } else {
    await io.awsAs('deploy', ['cloudformation', 'execute-change-set', '--stack-name', RUNTIME_STACK,
      '--change-set-name', changeSetName]);
    // The change set landed. Record it here, at the mutation, before the stack
    // read-back, the ECS identity proof, `/health` and the 300-second bake: every
    // one of those gates can still refuse, and the failed run then names the stack
    // it already changed. `deploy-runtime` executes the change set itself, so it
    // records through the same mechanism as `io.deploy`/`io.destroy` instead of
    // relying on either of them.
    io.markChanged(RUNTIME_STACK);
    await waitForTerminalStack(io, RUNTIME_STACK);
  }

  // Read back the deployed template and parameters, then prove the identity.
  const stack = await describeStack(io, RUNTIME_STACK);
  if (!runtimeExists(stack) || !terminalStackStatuses.has(stack.StackStatus)) {
    throw new Error(`The Runtime stack is not terminal after deploy; observed ${stack?.StackStatus ?? 'absent'}`);
  }
  const body = (await io.aws(['cloudformation', 'get-template', '--stack-name', RUNTIME_STACK,
    '--template-stage', 'Original'])).TemplateBody;
  const template = typeof body === 'string' ? parseJson(body) : body;
  const templateSha256 = canonicalDeployedTemplateHash(template);
  normaliseDeployedTemplate(template);
  const after = deployedParameterMap(stack);
  for (const key of RUNTIME_DEPLOY_PARAMETER_KEYS) {
    if (after.get(key) !== parameters[key]) {
      throw new Error(`The deployed Runtime parameter ${key} does not match the requested deployment`);
    }
  }

  // The two ECS service identities stay a fail-closed proof of the deployed
  // release: an ACTIVE service at its desired count, one COMPLETED rollout, and a
  // task definition carrying the deployed image digest. Issue #316: the rollout is
  // now observed inside the recorded settle window instead of from one read, and a
  // refusal writes `beta-anywear-ecs-steady-state-unmet` with the facts behind it
  // before it throws. The success line prints the proof as
  // `beta-anywear-ecs-identity` with the settle facts, before the edge repair,
  // `/health` and the bake, so a later refusal still shows the platform side was
  // coherent. Both are log lines, not records (#207).
  const ecs = await observeEcsIdentities(io, release, cluster);
  process.stdout.write(JSON.stringify({ gate: ECS_IDENTITY_EVENT, result: 'proven', services: ecs.services,
    settle: ecs.settle }) + '\n');
  // Issue #254: the Runtime stack is terminal and its identities are proven, so
  // the edge repair runs here — before the `/health` read and the bake use the
  // public endpoint. A matching parameter writes nothing; a stale one writes the
  // Base stack's single parameter and is recorded as a landed change.
  await repairApiOrigin(io, stack);
  const apiBaseUrl = new Map(inputs.map((row) => [row.parameter, row])).has('/anywear/beta/api_base_url')
    ? (await io.aws(['ssm', 'get-parameter', '--name', '/anywear/beta/api_base_url'])).Parameter?.Value : undefined;
  if (typeof apiBaseUrl !== 'string' || !/^https:\/\//.test(apiBaseUrl)) throw new Error('The stage contract api_base_url is unavailable');
  const minimumClientVersion = await health(apiBaseUrl, release, { sleep: io.sleep });
  // Issue #316: the bake inherits the deployment ids the proof settled on, so a
  // sample can only pass on this run's own deployment. The count half keeps its own
  // `max_gap_seconds` rule inside `evaluateBake`; it is not judged here.
  const gate = await bake({ stage: 'beta', stack: RUNTIME_STACK, apiBaseUrl, cluster,
    queueUrls, logGroup: '/anywear/beta/worker',
    serviceSha: release.serviceCommit, imageDigest: release.imageDigest,
    baselineDeploymentIds: ecs.primaryDeploymentIds,
    now: io.now, sleep: io.sleep, fetchImpl: fetch, runAws: await io.runtimeAwsRunner() });
  if (gate.result !== 'passed') {
    // Issue #336: the failing signals are the step-log record — their names and
    // states alone could not say what breached, by how much or where. Each line
    // carries the signal, its state, the judged value, its threshold and the
    // queue, metric or log it came from; the thrown summary keeps the count.
    for (const line of bakeFailureLines(gate)) process.stdout.write(`${line}\n`);
    throw new Error(bakeFailureSummary(gate));
  }
  // The bake's verdict is a run fact: the deploy step log carries it, and no
  // record member does.
  process.stdout.write(`${JSON.stringify({ gate: gate.name, result: gate.result,
    duration_seconds: gate.duration_seconds, probes_sent: gate.probe.probes_sent,
    service_sha: release.serviceCommit, image_digest: release.imageDigest,
    minimum_client_version: minimumClientVersion, template_sha256: templateSha256 })}\n`);
  return deployedIdentity({ release, minimumClientVersion, templateSha256 });
}

/** `stop-runtime`: delete the agent stack then the release slice; absent Runtime is the accepted no-op. */
export async function stopRuntime({ io, env }) {
  const base = await describeStack(io, BASE_STACK);
  if (!terminalStackStatuses.has(base?.StackStatus)) {
    throw new Error(`stop-runtime requires a terminal Base stack; observed ${base?.StackStatus ?? 'unavailable'}`);
  }
  const runtime = await describeStack(io, RUNTIME_STACK);
  const agent = await deployStackRead(io, AGENT_STACK);
  // The delete order is a hard dependency, not tidiness: the agent stack's
  // `AgentTargetGroupArn` parameter points at a Runtime-owned resource, so the
  // Runtime stack must outlive it. Both readbacks happen before anything is
  // deleted, so a racing stack refuses without a partial deletion.
  if (agent !== undefined && !terminalStackStatuses.has(agent.StackStatus)) {
    throw new Error(`stop-runtime requires a terminal ${AGENT_STACK}; observed ${agent.StackStatus}; nothing was deleted and ${RUNTIME_STACK} is untouched`);
  }
  if (runtimeExists(runtime) && !terminalStackStatuses.has(runtime.StackStatus)) {
    throw new Error(`stop-runtime requires a terminal Runtime stack; observed ${runtime.StackStatus}`);
  }
  // Delete the agent stack first, then the Runtime stack.
  if (agent !== undefined) await io.destroy(AGENT_STACK);
  if (!runtimeExists(runtime)) return 'absent';
  await io.destroy(RUNTIME_STACK);
  return 'destroyed';
}
