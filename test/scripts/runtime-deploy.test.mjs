import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DECLARED_DIAGNOSTIC_EXCLUSION,
  DECLARED_DIAGNOSTIC_RESOURCE_TYPES,
  ECS_IDENTITY_EVENT,
  ECS_STEADY_STATE_EVENT,
  RUNTIME_DEPLOY_PARAMETER_KEYS,
  RUNTIME_STACK,
  SCHEMA_CARRY_FORWARD_EVENT,
  apiOriginUpdateArguments,
  classifyChangeSet,
  deployRuntime,
  readRuntimeHealth,
  runtimeCdkDeployArguments,
  runtimeChangeSetName,
  runtimeDeployParameters,
  schemaCarryForwardAdmitted,
  stopRuntime,
} from '../../scripts/lib/runtime-deploy.mjs';
import {
  RUNTIME_ECS_CLUSTER_INPUT,
  RUNTIME_QUEUE_URL_NAMES,
  RUNTIME_STAGE_INPUT_NAMES,
  readRuntimeStageContract,
  runtimeBakeQueueUrls,
  runtimeEcsClusterName,
  runtimeStageInputBatches,
} from '../../scripts/lib/runtime-stage-inputs.mjs';
import { runOperation, validateOperationInputs } from '../../scripts/runtime-operation.mjs';
import { sha256 } from '../../scripts/lib/json-contract.mjs';
import { failedGate } from '../../scripts/lib/bake-gate.mjs';
import {
  SchemaBoundaryError, SCHEMA_GATE_STAGE_AFTER_CARRY_FORWARD, SCHEMA_GATE_STAGE_BEFORE_MUTATION,
  SCHEMA_READER_EXITS, runSchemaBoundaryGate,
} from '../../scripts/lib/schema-gate.mjs';
import { DEPLOYMENT_GATE_SIGNAL_NAMES, taskDefinitionContentHash } from '../../lib/contracts.mjs';
import { gateBlock, IMAGE_DIGEST, SERVICE_SHA } from '../contracts/gate-fixture.mjs';

// Credential-free tests for the `deploy-runtime` operation (#195, #194). The
// synthesis, health probe, bake and schema-boundary gate are injected; every AWS
// surface is a fake that records calls, so each failure leaves the stack untouched
// and writes no deployment record (#207).
const release = { releaseTag: `service-artifacts-${SERVICE_SHA}`, serviceCommit: SERVICE_SHA, imageDigest: IMAGE_DIGEST };
// The gate's admitted comparison is a return value and a log line now, so a fake
// gate that resolves is all the deploy path needs from it.
const SCHEMA_GATE = async () => ({ result: 'compatible' });
const env = (overrides = {}) => ({
  GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main', GITHUB_REF: 'refs/heads/main',
  INFRA_OPERATION: 'deploy-runtime', INFRA_RETENTION_PROTECTION: 'true',
  // #226: this deploy was dispatched by a human, so the deploy chain's context is
  // the workflow default pair.
  DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: '', ...overrides,
});
const TEMPLATE = JSON.parse(readFileSync('test/fixtures/runtime-template.json', 'utf8'));
const SYNTHESIZED = { template: TEMPLATE, raw_sha256: 'a'.repeat(64),
  normalised_sha256: 'b15d6e6e31fde8efbea7e88e4a731a1209864cd2aeb2502bf43e7059c4b28853' };
const deploy = (options) => deployRuntime({ schemaGate: SCHEMA_GATE, ...options });
const HEALTH = async () => 0;
const BAKE = async () => gateBlock();
const SSM = ['vlm_config_arn', 'cloudfront_prefix_list_id'].map((name) => ({ name }));
// The contract values the deploy reads: the two reviewed constants, the API
// endpoint, the four queue URLs and the ECS cluster name. Never literals in the
// operation itself.
const QUEUE_URLS = Object.freeze({
  '/anywear/beta/vto_queue_url': 'https://sqs.ap-east-1.amazonaws.com/650880818323/beta-anywear-vto',
  '/anywear/beta/auto_tagging_queue_url': 'https://sqs.ap-east-1.amazonaws.com/650880818323/beta-anywear-auto-tagging',
  '/anywear/beta/vto_dlq_url': 'https://sqs.ap-east-1.amazonaws.com/650880818323/beta-anywear-vto-dlq',
  '/anywear/beta/auto_tagging_dlq_url': 'https://sqs.ap-east-1.amazonaws.com/650880818323/beta-anywear-auto-tagging-dlq',
});
const CONTRACT_VALUES = Object.freeze({
  '/anywear/beta/vlm_config_arn': 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/vlm_config-AbCdEf',
  '/anywear/beta/cloudfront_prefix_list_id': 'pl-0123456789abcdef',
  '/anywear/beta/api_base_url': 'https://d111111abcdef8.cloudfront.net',
  '/anywear/beta/ecs_cluster_name': 'beta-anywear',
  ...QUEUE_URLS,
});
const stageValue = (name) => CONTRACT_VALUES[name] ?? `value:${name}`;

// The bake's options are captured so the tests prove what the operation actually
// handed the gate, not only what the helpers would accept.
function capturingBake(gate = () => gateBlock()) {
  const baked = [];
  return { baked, bake: async (options) => { baked.push(options); return gate(); } };
}

// The real CloudFormation change-set row shape: `Type` is always `Resource` and
// the action is `ResourceChange.Action`. Issue #220's first deployment was refused
// because the guard read `Type`; every fixture below is built from this shape so
// the classifier and both guards are exercised the way a live change set is.
function changeRow(action, { logicalId, resourceType, replacement = 'False' }) {
  return {
    Type: 'Resource',
    ResourceChange: { Action: action, LogicalResourceId: logicalId, ResourceType: resourceType, Replacement: replacement },
  };
}


function liveStack({ identityUnchanged = true, terminal = true, origin = API_ORIGIN_OLD } = {}) {
  return {
    StackName: RUNTIME_STACK, StackStatus: terminal ? 'UPDATE_COMPLETE' : 'UPDATE_IN_PROGRESS',
    LastUpdatedTime: '2026-10-22T12:15:43.000Z',
    RoleARN: 'arn:aws:iam::650880818323:role/beta-service-deploy-cfn-role',
    Parameters: [
      { ParameterKey: 'ServiceCommitSha', ParameterValue: identityUnchanged ? SERVICE_SHA : 'b'.repeat(40) },
      { ParameterKey: 'ServiceImageDigest', ParameterValue: identityUnchanged ? IMAGE_DIGEST : `sha256:${'9'.repeat(64)}` },
      { ParameterKey: 'BetaApiSizingProfile', ParameterValue: 's1' },
      { ParameterKey: 'VlmConfigArn', ParameterValue: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/vlm_config-AbCdEf' },
      { ParameterKey: 'CloudFrontPrefixListId', ParameterValue: 'pl-0123456789abcdef' },
    ],
    // Issue #254: the load balancer the Base distribution's origin must follow.
    Outputs: [{ OutputKey: 'ApiLoadBalancerDnsName', OutputValue: origin }],
  };
}

// Issue #254: the Beta edge repair. The Base stack records the origin as its
// `ApiOriginDomainName` parameter, and the Runtime stack publishes the load
// balancer the same run created as `ApiLoadBalancerDnsName`. The default fixture
// is self-consistent (equal values), so every pre-existing success test keeps
// proving "equal writes nothing".
const API_ORIGIN_OLD = 'beta-anywear-api-2018499908.ap-east-1.elb.amazonaws.com';
const API_ORIGIN_NEW = 'beta-anywear-api-1554590841.ap-east-1.elb.amazonaws.com';
const BASE_STACK = 'AnyWearPlatformStack-beta';
const EGRESS_STACK = 'AnyWearEgressStack-beta';
const AGENT_STACK = 'AnyWearAgentRuntimeStack-beta';
const baseStackFixture = ({ parameters } = {}) => ({
  StackName: BASE_STACK, StackStatus: 'UPDATE_COMPLETE', LastUpdatedTime: '2026-10-28T02:47:06.000Z',
  Parameters: parameters ?? [{ ParameterKey: 'BootstrapVersion', ParameterValue: '7' },
    { ParameterKey: 'ApiOriginDomainName', ParameterValue: API_ORIGIN_OLD }],
});

// CloudFormation answers a missing stack with this exact ValidationError, which
// `describeStack` turns into `undefined`; the poll must treat that as a failure.
function baseAbsenceError(stackName) {
  const stderr = `aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${stackName} does not exist`;
  return Object.assign(new Error(stderr), { stderr });
}

// Issue #221: the ECS identity proof's fixtures. They are named so each test can
// assert the emitted identity against the exact definition the fake returned, and
// `fakeIo` clones them, so a per-test seam never leaks into another test.
function taskDefinitionFixture(purpose) {
  return { family: `beta-anywear-${purpose}`, taskRoleArn: `arn:aws:iam::650880818323:role/beta-anywear-${purpose}-task`,
    executionRoleArn: `arn:aws:iam::650880818323:role/beta-anywear-${purpose}-execution`, networkMode: 'awsvpc', cpu: '512', memory: '1024',
    containerDefinitions: [{ name: `${purpose}`, image: `650880818323.dkr.ecr.ap-east-1.amazonaws.com/beta-anywear-service@${IMAGE_DIGEST}`,
      command: ['node', 'dist/index.js'], environment: [] }] };
}
const TASK_DEFINITIONS = Object.freeze({ api: taskDefinitionFixture('api'), worker: taskDefinitionFixture('worker') });
// Issue #316: the worker deployment was created 14:53:12Z and the failing gate read
// once at 14:56:59Z (run 43606836697); ECS wrote `COMPLETED` at 14:57:22.051Z.
const ECS_CREATED_AT = '2026-11-15T14:53:12.000Z';
const ECS_FIRST_READ_MS = Date.parse('2026-11-15T14:56:59.000Z');
const ECS_POLL_MS = 15_000;
const ecsDeploymentFixture = (purpose, rolloutState = 'COMPLETED') => ({ id: `ecs-svc/${purpose}`,
  status: 'PRIMARY', rolloutState, rolloutStateReason: null, createdAt: ECS_CREATED_AT, updatedAt: ECS_CREATED_AT,
  taskDefinition: `arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-${purpose}:7`,
  runningCount: 1, desiredCount: 1, pendingCount: 0, failedTasks: 0 });
const ecsServiceFixture = (purpose, { rolloutState = 'COMPLETED', runningCount = 1 } = {}) => ({
  serviceName: `beta-anywear-${purpose}`, status: 'ACTIVE',
  serviceArn: `arn:aws:ecs:ap-east-1:650880818323:service/beta-anywear/beta-anywear-${purpose}`,
  taskDefinition: `arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-${purpose}:7`,
  runningCount, desiredCount: 1, deployments: [ecsDeploymentFixture(purpose, rolloutState)],
});
const ECS_SERVICES = Object.freeze(['api', 'worker'].map((purpose) => ecsServiceFixture(purpose)));

function fakeIo({ base = baseStackFixture(), runtime = liveStack(), changeSet = undefined,
  executeError = undefined, postExecuteRuntime = undefined, updateError = undefined,
  updateDelays = 0, updateStaleReads = 0, updateRollback = false,
  pollReadError = undefined, pollAbsent = false,
  // Issue #415: the agent stack is absent unless a lifecycle test supplies it.
  agentStack = undefined,
  // Issue #421: the migration preconditions read the Egress stack, and the launch
  // of the `beta-anywear-migrate` one-shot is recorded (or made to fail) so the
  // carry-forward is observable without an AWS call.
  egressStack = { StackName: EGRESS_STACK, StackStatus: 'UPDATE_COMPLETE' },
  oneShotError = undefined,
  ecsServices = ECS_SERVICES, ecsReads = undefined, ecsTasks = [], describeServicesError = undefined,
  taskDefinitions = TASK_DEFINITIONS, clock = undefined } = {}) {
  const calls = [];
  // Issue #421: every one-shot the run launches, in order. A forced refusal before
  // the launch leaves this empty, which is what the failed-run summary keys on.
  const oneShots = [];
  // The changed-stack set the failed-run summary publishes. It starts as the
  // fake's own array and `runOperation` re-binds it to the array it owns.
  const changedStacks = [];
  let runtimeObserved = runtime;
  // Issue #316: the proof polls on the injected clock, so a test whose rollout
  // changes between reads supplies `ecsReads` (one snapshot per read) and an
  // advancing `clock`. The default is a fixed clock at the incident's read instant
  // and a no-op sleep, which is enough for an already-settled service.
  const now = clock?.now ?? (() => ECS_FIRST_READ_MS);
  const sleep = clock?.sleep ?? (async () => {});
  let ecsReadCount = 0;
  // A deleted change set can no longer be described. The fail-closed path deletes
  // the set, so a post-delete describe is a test failure: the operation must not
  // depend on re-reading a deleted set.
  let changeSetDeleted = false;
  // Issue #254's repair poll: after `update-stack` the fake can still answer with
  // the pre-update terminal state for a few reads (`updateStaleReads`), then with
  // `UPDATE_IN_PROGRESS` reads (`updateDelays`), then with the updated stack. A
  // post-update read can also fault once (`pollReadError`) or report absence
  // (`pollAbsent`) to prove the repair names the edge instead of polling on.
  let staleReads = 0;
  let inProgressReads = 0;
  let updateAccepted = false;
  let pollReadFailures = 0;
  let pollAbsences = 0;
  let preUpdateBase;
  const io = {
    calls, changedStacks, now, sleep,
    // The one changed-stack mechanism: the fake proves the operation records a
    // landed mutation through `io.markChanged`, not by reaching into its own state.
    markChanged(stack) { io.changedStacks.push(stack); },
    async aws(args) {
      const key = `${args[0]}/${args[1]}`;
      calls.push({ session: 'runtime', key, args });
      if (key === 'sts/get-caller-identity') return { Account: '650880818323' };
      if (key === 'ecr/describe-images') {
        const tag = args[args.indexOf('--image-ids') + 1].replace(/^imageTag=/, '');
        return { imageDetails: [{ imageTags: [tag], imageDigest: IMAGE_DIGEST }] };
      }
      if (key === 'cloudformation/describe-stacks') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === BASE_STACK) {
          if (!base) throw new Error(`Stack ${BASE_STACK} does not exist`);
          if (updateAccepted && pollReadError && pollReadFailures < 1) {
            pollReadFailures += 1;
            throw pollReadError;
          }
          if (updateAccepted && pollAbsent && pollAbsences < 1) {
            pollAbsences += 1;
            throw baseAbsenceError(BASE_STACK);
          }
          if (staleReads > 0) { staleReads -= 1; return { Stacks: [structuredClone(preUpdateBase)] }; }
          if (inProgressReads > 0) {
            inProgressReads -= 1;
            return { Stacks: [{ ...structuredClone(base), StackStatus: 'UPDATE_IN_PROGRESS' }] };
          }
          return { Stacks: [structuredClone(base)] };
        }
        if (name === RUNTIME_STACK) {
          if (runtimeObserved) return { Stacks: [runtimeObserved] };
          throw new Error(`Stack with id ${RUNTIME_STACK} does not exist`);
        }
        if (name === EGRESS_STACK) {
          if (!egressStack) throw baseAbsenceError(EGRESS_STACK);
          return { Stacks: [structuredClone(egressStack)] };
        }
        if (name === AGENT_STACK) {
          // An absent agent stack is the normal never-deployed state for the
          // migration preconditions.
          if (!agentStack) throw baseAbsenceError(AGENT_STACK);
          return { Stacks: [structuredClone(agentStack)] };
        }
        throw new Error(`unexpected stack ${name}`);
      }
      if (key === 'cloudformation/get-template') return { TemplateBody: JSON.stringify(TEMPLATE) };
      if (key === 'ssm/get-parameters') {
        const names = args.slice(args.indexOf('--names') + 1);
        return { Parameters: names.map((name) => ({ Name: name, Version: 3, Value: stageValue(name) })) };
      }
      if (key === 'ssm/get-parameter') {
        const name = args[args.indexOf('--name') + 1];
        return { Parameter: { Name: name, Version: 3, Value: stageValue(name) } };
      }
      if (key === 'ecs/describe-services') {
        if (describeServicesError) throw describeServicesError;
        // The snapshot for this read: `ecsReads` models a rollout that changes
        // between polls, and the last snapshot repeats once the list runs out.
        const snapshot = ecsReads === undefined ? ecsServices
          : ecsReads[Math.min(ecsReadCount, ecsReads.length - 1)];
        ecsReadCount += 1;
        return { services: structuredClone(snapshot) };
      }
      if (key === 'ecs/list-tasks') {
        const desiredStatus = args[args.indexOf('--desired-status') + 1];
        return { taskArns: desiredStatus === 'RUNNING' ? ecsTasks.map((task) => task.taskArn) : [] };
      }
      if (key === 'ecs/describe-tasks') {
        return { tasks: structuredClone(ecsTasks) };
      }
      if (key === 'ecs/describe-task-definition') {
        const arn = args[args.indexOf('--task-definition') + 1];
        const purpose = arn.includes('worker') ? 'worker' : 'api';
        return { taskDefinition: structuredClone(taskDefinitions[purpose]) };
      }
      throw new Error(`unexpected runtime read ${key}`);
    },
    async awsAs(session, args) {
      calls.push({ session, key: `${args[0]}/${args[1]}`, args });
      // Issue #415: the agent stack is read through the deploy session.
      if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === 'AnyWearAgentRuntimeStack-beta') {
          if (!agentStack) throw baseAbsenceError(name);
          return { Stacks: [structuredClone(agentStack)] };
        }
      }
      if (args[1] === 'describe-change-set') {
        if (changeSetDeleted) throw new Error('describe-change-set after delete-change-set');
        return changeSet;
      }
      if (args[1] === 'delete-change-set') changeSetDeleted = true;
      if (args[1] === 'execute-change-set') {
        if (executeError) throw executeError;
        runtimeObserved = postExecuteRuntime ?? liveStack();
      }
      if (args[1] === 'update-stack') {
        if (updateError) throw updateError;
        const value = args.find((arg) => typeof arg === 'string'
          && arg.startsWith('ParameterKey=ApiOriginDomainName,ParameterValue='));
        preUpdateBase = structuredClone(base);
        base.Parameters = base.Parameters.map((entry) => (entry.ParameterKey === 'ApiOriginDomainName'
          ? { ...entry, ParameterValue: value.slice('ParameterKey=ApiOriginDomainName,ParameterValue='.length) }
          : entry));
        base.LastUpdatedTime = '2026-11-01T12:00:00.000Z';
        updateAccepted = true;
        staleReads = updateStaleReads;
        inProgressReads = updateDelays;
        if (updateRollback) base.StackStatus = 'UPDATE_ROLLBACK_COMPLETE';
      }
      return {};
    },
    async deployRuntimeChangeSet({ args }) { calls.push({ session: 'deploy', key: 'cdk/deploy', args }); },
    async runtimeAwsRunner() { return () => '{}'; },
    async destroy(stack) { calls.push({ session: 'deploy', key: 'cdk/destroy', stack }); },
    // Issue #421: the shared `migrate` helper's launch surface. The fake records
    // the family and the release revision, and can throw the way a failed
    // `beta-anywear-migrate` task does after it printed its identity.
    async oneShot(role, revision) {
      oneShots.push({ role, revision });
      calls.push({ session: 'runtime', key: `one-shot/${role}`, role, revision });
      if (oneShotError) throw oneShotError;
    },
  };
  return { io, calls, oneShots, setRuntime: (value) => { runtimeObserved = value; } };
}

test('the five deploy parameters are the release identity, the retained sizing profile and the two reviewed constants', () => {
  assert.deepEqual([...RUNTIME_DEPLOY_PARAMETER_KEYS], ['ServiceImageDigest', 'ServiceCommitSha',
    'BetaApiSizingProfile', 'VlmConfigArn', 'CloudFrontPrefixListId']);
  const parameters = runtimeDeployParameters({ liveParameters: [], deployValues: { VlmConfigArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:x', CloudFrontPrefixListId: 'pl-1' },
    release });
  assert.deepEqual(Object.keys(parameters).sort(), [...RUNTIME_DEPLOY_PARAMETER_KEYS].sort());
  assert.equal(Object.keys(parameters).length, 5);
  // The reviewed default applies only when the live stack never carried it.
  assert.equal(parameters.BetaApiSizingProfile, 's1');
  const retained = runtimeDeployParameters({ liveParameters: liveStack().Parameters,
    deployValues: { VlmConfigArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:x', CloudFrontPrefixListId: 'pl-1' }, release });
  assert.equal(retained.BetaApiSizingProfile, 's1');
  assert.throws(() => runtimeDeployParameters({ liveParameters: [{ ParameterKey: 'BetaApiSizingProfile', ParameterValue: 's3' }],
    deployValues: { VlmConfigArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:x', CloudFrontPrefixListId: 'pl-1' }, release }), /Unreviewed retained Beta sizing profile/);
  assert.throws(() => runtimeDeployParameters({ liveParameters: [], deployValues: { VlmConfigArn: 'x', CloudFrontPrefixListId: 'pl-1' },
    release: { ...release, imageDigest: 'not-a-digest' } }), /Invalid release image digest/);
});

test('the bake input helpers accept only full contract URLs and the contract cluster, never queue names', () => {
  const values = new Map(Object.entries(CONTRACT_VALUES));
  const queueUrls = runtimeBakeQueueUrls(values);
  assert.deepEqual(queueUrls, {
    vto: QUEUE_URLS['/anywear/beta/vto_queue_url'],
    auto_tagging: QUEUE_URLS['/anywear/beta/auto_tagging_queue_url'],
    vto_dlq: QUEUE_URLS['/anywear/beta/vto_dlq_url'],
    auto_tagging_dlq: QUEUE_URLS['/anywear/beta/auto_tagging_dlq_url'],
  });
  assert.ok(Object.isFrozen(queueUrls));
  // Issue #195 blocking fix: the review found the deploy passing queue *names* to
  // `sqs get-queue-attributes --queue-url`. Every value must be a full https URL.
  for (const url of Object.values(queueUrls)) assert.match(url, /^https:\/\/sqs\./);
  assert.equal(runtimeEcsClusterName(values), 'beta-anywear');
  // The hardcoded names the operation used before the fix now fail closed.
  const HARDCODED_NAMES = { vto: 'beta-anywear-vto', auto_tagging: 'beta-anywear-auto-tagging',
    vto_dlq: 'beta-anywear-vto-dlq', auto_tagging_dlq: 'beta-anywear-auto-tagging-dlq' };
  for (const [purpose, name] of Object.entries(RUNTIME_QUEUE_URL_NAMES)) {
    assert.throws(() => runtimeBakeQueueUrls(new Map(values).set(name, HARDCODED_NAMES[purpose])),
      new RegExp(`${name} is not an https://sqs\\. queue URL`), purpose);
    const missing = new Map(values);
    missing.delete(name);
    assert.throws(() => runtimeBakeQueueUrls(missing), /is not an https:\/\/sqs\. queue URL/, purpose);
    for (const malformed of [`http://sqs.ap-east-1.amazonaws.com/650880818323/q`, 'https://sqs.', 'beta-anywear-vto']) {
      assert.throws(() => runtimeBakeQueueUrls(new Map(values).set(name, malformed)), /not an https:\/\/sqs\./,
        `${purpose}: ${malformed}`);
    }
  }
  for (const cluster of [undefined, '', 'beta anywear', 'beta-anywear/other']) {
    assert.throws(() => runtimeEcsClusterName(new Map(values).set(RUNTIME_ECS_CLUSTER_INPUT, cluster)),
      /ecs_cluster_name is not an ECS cluster name/, String(cluster));
  }
  assert.throws(() => runtimeEcsClusterName(new Map()), /ecs_cluster_name is not an ECS cluster name/);
});

test('the CDK arguments pass one stack-qualified flag per parameter and disable previous parameters', () => {
  const parameters = Object.fromEntries(RUNTIME_DEPLOY_PARAMETER_KEYS.map((key) => [key, `${key}-value`]));
  const args = runtimeCdkDeployArguments({ parameters, changeSetName: 'anywear-runtime-1', retentionProtection: 'true' });
  assert.deepEqual(args.slice(0, 6), ['cdk', 'deploy', RUNTIME_STACK, '--exclusively', '--require-approval', 'never']);
  assert.ok(args.includes('--no-execute'));
  assert.ok(args.includes('deployScope=runtime'));
  // #382: the deleted switches never reach the CDK CLI; the context keys are
  // refused by `bin/infra.ts`, so the operation passes only the two live values.
  assert.equal(args.some((arg) => arg.startsWith('identityPhase=')), false);
  assert.equal(args.some((arg) => arg.startsWith('legacyRoleSource=')), false);
  assert.ok(!args.some((arg) => arg.startsWith('artifactDirectory=')));
  assert.ok(!args.includes('--role-arn'), 'the standard synthesizer chooses the execution role');
  // Issue #194: the CLI's `--parameters` is an `array` option with `nargs: 1` and
  // documents `STACK:KEY=VALUE`, so the single-flag form kept only its first value
  // and `--previous-parameters` (default true) retained the rest. The exact array
  // is asserted, so a missing pair or a missing fail-closed flag fails this test.
  assert.deepEqual(args, ['cdk', 'deploy', RUNTIME_STACK, '--exclusively', '--require-approval', 'never',
    '--no-execute', '--change-set-name', 'anywear-runtime-1',
    '-c', 'deployScope=runtime', '-c', 'stage=beta', '-c', 'ecrImageRetention=true',
    '--previous-parameters=false',
    ...RUNTIME_DEPLOY_PARAMETER_KEYS.flatMap((key) => ['--parameters', `${RUNTIME_STACK}:${key}=${key}-value`])]);
  assert.equal(args.filter((arg) => arg === '--parameters').length, 5,
    'every parameter needs its own --parameters flag (nargs: 1)');
  for (const key of RUNTIME_DEPLOY_PARAMETER_KEYS) {
    assert.ok(args.includes(`${RUNTIME_STACK}:${key}=${key}-value`), key);
    assert.ok(!args.includes(`${key}=${key}-value`), `${key} must be stack-qualified`);
  }
  assert.throws(() => runtimeCdkDeployArguments({ parameters: { ServiceCommitSha: 'x' }, changeSetName: 'anywear-runtime-1',
    retentionProtection: 'true' }), /exactly the five reviewed parameters/);
});

test('a change set is classified as converged or as a delta', () => {
  assert.deepEqual(classifyChangeSet(undefined).converged, true);
  assert.deepEqual(classifyChangeSet({ Status: 'FAILED', StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." }), {
    converged: true, failed: false, status: 'FAILED', execution_status: 'unknown',
    reason: "The submitted information didn't contain changes. Submit different information to create a change set.",
    changes: [], resource_changes: [], diagnostic_changes: [], replacement: false,
  });
  assert.equal(classifyChangeSet({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [] }).converged, true);
  const delta = classifyChangeSet({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
    changeRow('Modify', { logicalId: 'ComputeRuntimeApiServiceD2475D0A', resourceType: 'AWS::ECS::Service', replacement: 'Conditional' }),
    changeRow('Add', { logicalId: 'New', resourceType: 'AWS::S3::Bucket' }),
  ] });
  assert.equal(delta.converged, false);
  assert.equal(delta.replacement, true);
  // The real row keeps the change-set row type in `action` and the real action in
  // `action_type`; the guards judge the latter (issue #220's deployment defect).
  assert.equal(delta.changes[0].action, 'Resource');
  assert.equal(delta.changes[0].action_type, 'Modify');
  assert.equal(delta.changes[1].action_type, 'Add');

  // Issue #195: `AWS::CDK::Metadata` is the declared diagnostic metadata the
  // template normalisation drops, so a change to it is evidence, not a stack
  // change, a delta or a replacement.
  assert.deepEqual(DECLARED_DIAGNOSTIC_RESOURCE_TYPES, ['AWS::CDK::Metadata']);
  const diagnostic = classifyChangeSet({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
    changeRow('Modify', { logicalId: 'CDKMetadata', resourceType: 'AWS::CDK::Metadata', replacement: 'Conditional' })] });
  const diagnosticRow = { action: 'Resource', logical_id: 'CDKMetadata', resource_type: 'AWS::CDK::Metadata',
    action_type: 'Modify', replacement: 'Conditional', declared_diagnostic: true, excluded: DECLARED_DIAGNOSTIC_EXCLUSION };
  assert.equal(diagnostic.converged, true);
  assert.equal(diagnostic.failed, false);
  assert.equal(diagnostic.replacement, false, 'a diagnostic conditional replacement is not a replacement');
  assert.deepEqual(diagnostic.resource_changes, []);
  assert.deepEqual(diagnostic.diagnostic_changes, [diagnosticRow]);
  assert.deepEqual(diagnostic.changes, [diagnosticRow]);

  // A real non-replacement Modify beside a diagnostic row is admitted by the issue
  // #220 rule; only real rows count and only their replacement flags report.
  const mixed = classifyChangeSet({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
    changeRow('Modify', { logicalId: 'ComputeRuntimeApiServiceD2475D0A', resourceType: 'AWS::ECS::Service' }),
    changeRow('Modify', { logicalId: 'CDKMetadata', resourceType: 'AWS::CDK::Metadata', replacement: 'Conditional' })] });
  assert.equal(mixed.converged, false);
  assert.equal(mixed.replacement, false, 'the diagnostic row does not raise the replacement flag');
  assert.deepEqual(mixed.resource_changes.map((change) => change.logical_id), ['ComputeRuntimeApiServiceD2475D0A']);
});

test('/health identity mismatches fail immediately and an unavailable endpoint times out', async () => {
  const fetchJson = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  await assert.rejects(readRuntimeHealth('https://example.cloudfront.net', release,
    { fetchImpl: fetchJson({ status: 'ok', service_commit: 'd'.repeat(40), image_digest: IMAGE_DIGEST, minimum_client_version: 0 }) }),
  /health commit/);
  await assert.rejects(readRuntimeHealth('https://example.cloudfront.net', release,
    { fetchImpl: fetchJson({ status: 'ok', service_commit: SERVICE_SHA, image_digest: IMAGE_DIGEST, minimum_client_version: -1 }) }),
  /minimum client version/);
  await assert.rejects(readRuntimeHealth('https://example.cloudfront.net', release,
    { fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }), timeoutMs: 1 }), /did not identify the release/);
  assert.equal(await readRuntimeHealth('https://example.cloudfront.net', release,
    { fetchImpl: fetchJson({ status: 'ok', service_commit: SERVICE_SHA, image_digest: IMAGE_DIGEST, minimum_client_version: 4 }) }), 4);
});

test('a non-terminal Base or Runtime fails before any change set or mutation', async () => {
  await assert.rejects(deploy({ env: env(), release,
    io: fakeIo({ base: { StackName: 'AnyWearPlatformStack-beta', StackStatus: 'UPDATE_IN_PROGRESS' } }).io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }), /terminal Base stack/);
  const nonTerminal = fakeIo({ runtime: liveStack({ terminal: false }) });
  await assert.rejects(deploy({ env: env(), release, io: nonTerminal.io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }), /terminal Runtime stack/);
  assert.equal(nonTerminal.calls.some((call) => call.key === 'cdk/deploy'), false);
});

// Issue #194 acceptance: a schema-boundary refusal stops the run at the gate. The
// gate is the real runner (only its asset, probe, log and comparison transport are
// injected), so the refusal is the production one. Nothing after the gate runs: no
// synthesis, no CDK change-set call, no deployed identity.
test('a schema-boundary refusal fails the run before synthesis, the change set and the record', async () => {
  const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
    StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
  const assetBytes = readFileSync('test/fixtures/schema-boundary/schema-asset.json');
  const liveRead = JSON.parse(readFileSync('test/fixtures/schema-boundary/live-read-compatible.json', 'utf8'));
  // Synthetic ahead variant: one applied row the release does not contain. The
  // captured last serial is 133, so the next applied row would be 134.
  const ahead = structuredClone(liveRead);
  ahead.applied.push({ id: 134, tag: '0026_newer_fly', created_at: ahead.applied.at(-1).created_at + 1000,
    hash: 'f'.repeat(64) });
  const definitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:7';
  const task = { taskArn: `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'a'.repeat(32)}`,
    clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear', lastStatus: 'STOPPED',
    taskDefinitionArn: definitionArn,
    containers: [{ name: 'OneShot', exitCode: 0, imageDigest: IMAGE_DIGEST }] };
  const definition = { family: 'beta-anywear-verify', taskDefinitionArn: definitionArn };
  let synthesized = 0;
  await assert.rejects(deploy({ env: env(), release, io,
    synthesize: async () => { synthesized += 1; return SYNTHESIZED; }, health: HEALTH, bake: BAKE,
    schemaGate: (options) => runSchemaBoundaryGate({ ...options,
      loadAsset: async () => ({ asset: JSON.parse(assetBytes.toString('utf8')), bytes: assetBytes,
        sha256: sha256(assetBytes) }),
      probe: async () => ({ task, definition }), readLog: async () => ahead }) }),
  (error) => error instanceof SchemaBoundaryError && error.reason === 'applied-beyond-release'
    && /expected release journal ends at 0025_new_human_fly/.test(error.message)
    && /observed database row 134 at index 26 0026_newer_fly/.test(error.message));
  assert.equal(synthesized, 0, 'synthesis never runs after a refusal');
  assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false, 'no CDK change-set call');
  assert.equal(calls.some((call) => call.key === 'cloudformation/describe-change-set'), false);
});

// Issue #252 acceptance: the schema-journal connect timeout (exit 4) is a named
// refusal, and it still stops the run at the gate before synthesis, the change
// set and any stack mutation. The real gate runs; only its transport is injected.
test('a schema-journal connect timeout fails the run before synthesis, the change set and the record', async () => {
  const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
    StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
  const assetBytes = readFileSync('test/fixtures/schema-boundary/schema-asset.json');
  const definitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:207';
  const task = { taskArn: `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'a'.repeat(32)}`,
    clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear', lastStatus: 'STOPPED',
    taskDefinitionArn: definitionArn,
    containers: [{ name: 'OneShot', exitCode: 4, imageDigest: IMAGE_DIGEST }] };
  const definition = { family: 'beta-anywear-verify', taskDefinitionArn: definitionArn };
  let synthesized = 0;
  let logReads = 0;
  await assert.rejects(deploy({ env: env(), release, io,
    synthesize: async () => { synthesized += 1; return SYNTHESIZED; }, health: HEALTH, bake: BAKE,
    schemaGate: (options) => runSchemaBoundaryGate({ ...options,
      loadAsset: async () => ({ asset: JSON.parse(assetBytes.toString('utf8')), bytes: assetBytes,
        sha256: sha256(assetBytes) }),
      probe: async () => ({ task, definition }),
      readLog: async () => { logReads += 1; return null; } }) }),
  (error) => error instanceof SchemaBoundaryError && error.reason === 'reader-connect-timeout'
    && /connect timeout/i.test(error.message)
    && /did not answer in time/i.test(error.message)
    && /dispatch the run again/i.test(error.message)
    && /not a schema-boundary disagreement/i.test(error.message));
  assert.equal(synthesized, 0, 'synthesis never runs after a refusal');
  assert.equal(logReads, 0, 'the exit code is judged before any journal read');
  assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false, 'no CDK change-set call');
  assert.equal(calls.some((call) => call.key === 'cloudformation/describe-change-set'), false);
});

// Issue #257 acceptance: every named reader class (exits 5-11) is a refusal at
// the real gate, and it stops the run before synthesis, the change set and any
// stack mutation. The class comes from the exit code alone, so no task log is
// read. The mapping is the gate's own table, not a restated list.
test('every named reader refusal (exits 5-11) fails the run before synthesis, the change set and the record', async () => {
  const assetBytes = readFileSync('test/fixtures/schema-boundary/schema-asset.json');
  const definitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:257';
  for (const refusal of SCHEMA_READER_EXITS.filter((entry) => entry.exit >= 5)) {
    const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
      StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
    const task = { taskArn: `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'a'.repeat(32)}`,
      clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear', lastStatus: 'STOPPED',
      taskDefinitionArn: definitionArn,
      containers: [{ name: 'OneShot', exitCode: refusal.exit, imageDigest: IMAGE_DIGEST }] };
    const definition = { family: 'beta-anywear-verify', taskDefinitionArn: definitionArn };
    let synthesized = 0;
    let logReads = 0;
    let observed;
    await assert.rejects(deploy({ env: env(), release, io,
      synthesize: async () => { synthesized += 1; return SYNTHESIZED; }, health: HEALTH, bake: BAKE,
      schemaGate: (options) => runSchemaBoundaryGate({ ...options,
        loadAsset: async () => ({ asset: JSON.parse(assetBytes.toString('utf8')), bytes: assetBytes,
          sha256: sha256(assetBytes) }),
        probe: async () => ({ task, definition }),
        readLog: async () => { logReads += 1; return null; } }) }),
    (error) => { observed = error; return error instanceof SchemaBoundaryError; });
    assert.equal(observed.reason, refusal.reason, `exit ${refusal.exit}`);
    assert.equal(observed.evidence.reader.exit_code, refusal.exit, refusal.reason);
    assert.equal(observed.violations[0].observed, `exit code ${refusal.exit}`, refusal.reason);
    assert.match(observed.message, new RegExp(`the selected-image verify task exited ${refusal.exit}`));
    assert.equal(synthesized, 0, `${refusal.reason}: synthesis never runs after a refusal`);
    assert.equal(logReads, 0, `${refusal.reason}: the exit code is judged before any journal read`);
    assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false,
      `${refusal.reason}: no CDK change-set call`);
    assert.equal(calls.some((call) => call.key === 'cloudformation/describe-change-set'), false,
      `${refusal.reason}: no change-set describe`);
  }
});

// ---------------------------------------------------------------------------
// Issue #421: the schema carry-forward on the service deploy chain's `deploy`
// ---------------------------------------------------------------------------
// The committed fixtures are the release's 26-migration declaration and the
// compatible 26-row live read. The owed read is the synthetic truncated variant —
// 23 applied rows at recorded version 19 — which violates both owed minima and
// nothing else. The real gate runner runs with only its transport injected, so the
// refusal, the re-read and the action text are the production ones.
const SCHEMA_ASSET_BYTES = readFileSync('test/fixtures/schema-boundary/schema-asset.json');
const LIVE_SCHEMA_READ = JSON.parse(readFileSync('test/fixtures/schema-boundary/live-read-compatible.json', 'utf8'));
const OWED_SCHEMA_READ = (() => {
  const owed = structuredClone(LIVE_SCHEMA_READ);
  owed.applied_schema_version = 19;
  owed.applied = owed.applied.slice(0, 23);
  return owed;
})();
const OWED_MIGRATION_IDS = ['0023_sudden_the_order', '0024_fine_justice', '0025_new_human_fly'];
// The chain's entry event and the dispatching run URL the preflight requires.
const chainEnv = (overrides = {}) => env({ DELIVERY_TRIGGER: 'deploy',
  DISPATCHED_BY: 'https://github.com/anywear-ai/AnyWear-Service/actions/runs/123', ...overrides });

function verifyTask(exitCode) {
  const definitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:421';
  return {
    task: { taskArn: `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'a'.repeat(32)}`,
      clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear', lastStatus: 'STOPPED',
      taskDefinitionArn: definitionArn,
      containers: [{ name: 'OneShot', exitCode, imageDigest: IMAGE_DIGEST }] },
    definition: { family: 'beta-anywear-verify', taskDefinitionArn: definitionArn },
  };
}

// The real gate runner with its transport injected. `reads` is the sequence of
// applied journals returned, one per gate call; `probes` the task results. Each
// call's options are recorded, so the stage of the first read and of the re-read is
// an observed value.
function gatedSchema(reads, { probes = [verifyTask(0)], assetBytes = SCHEMA_ASSET_BYTES } = {}) {
  const calls = [];
  const gate = async (options) => {
    const index = calls.length;
    calls.push(options);
    const appliedRead = reads[Math.min(index, reads.length - 1)];
    const task = probes[Math.min(index, probes.length - 1)];
    return runSchemaBoundaryGate({ ...options,
      loadAsset: async () => ({ asset: JSON.parse(assetBytes.toString('utf8')), bytes: assetBytes,
        sha256: sha256(assetBytes) }),
      probe: async () => task,
      readLog: async () => (typeof appliedRead === 'function' ? appliedRead() : appliedRead) });
  };
  return { calls, gate };
}

test('an owed boundary on the deploy chain carries the migration, re-reads it and proceeds to the change set', async () => {
  const { io, calls, oneShots } = fakeIo();
  const schema = gatedSchema([OWED_SCHEMA_READ, LIVE_SCHEMA_READ]);
  let synthesized = 0;
  const captured = await captureStdout(() => deploy({ env: chainEnv(), release, io,
    synthesize: async () => { synthesized += 1; return SYNTHESIZED; }, health: HEALTH, bake: BAKE,
    schemaGate: schema.gate }));
  // The refusal is carried; the shared helper launches exactly one migrate one-shot
  // on the release image; the same gate re-reads; synthesis and the change set follow.
  assert.equal(schema.calls.length, 2, 'the boundary is read twice');
  assert.equal(schema.calls[0].stage, SCHEMA_GATE_STAGE_BEFORE_MUTATION);
  assert.equal(schema.calls[1].stage, SCHEMA_GATE_STAGE_AFTER_CARRY_FORWARD);
  assert.deepEqual(oneShots, [{ role: 'migrate', revision: { digest: IMAGE_DIGEST, commit: SERVICE_SHA } }],
    'exactly one beta-anywear-migrate launch, on the release digest and commit');
  assert.equal(synthesized, 1, 'synthesis runs only after the compatible re-read');
  assert.ok(calls.some((call) => call.key === 'cdk/deploy'), 'the change set is created');
  assert.ok(calls.some((call) => call.key === 'cloudformation/describe-change-set'));
  // The log order the acceptance criterion states: the carried refusal, the named
  // event line, the migrate task, then the compatible second gate line.
  const stdout = captured.stdout;
  const refusalAt = stdout.indexOf('below-minimum-version');
  const carryAt = stdout.indexOf(`"gate":"${SCHEMA_CARRY_FORWARD_EVENT}"`);
  const migrateAt = stdout.indexOf('migrate runs Service release');
  const compatibleAt = stdout.indexOf('"gate":"schema-boundary","result":"compatible"');
  assert.ok(refusalAt >= 0, 'the refusal was written to the run log');
  assert.ok(carryAt > refusalAt, 'the carry-forward line follows the refusal');
  assert.ok(migrateAt > carryAt, 'the migrate task line follows the carry-forward line');
  assert.ok(compatibleAt > migrateAt, 'the compatible re-read follows the migrate task');
  const refusalText = stdout.slice(refusalAt, carryAt);
  assert.ok(refusalText.includes('operation=migrate'), 'the carried refusal names the owed operation');
  assert.ok(refusalText.includes(`first owed migration ${OWED_MIGRATION_IDS[0]}`),
    'the carried refusal names the first owed migration');
  const carry = JSON.parse(stdout.split('\n').find((line) => line.includes(`"${SCHEMA_CARRY_FORWARD_EVENT}"`)));
  assert.deepEqual(carry.release, { tag: release.releaseTag, service_commit: SERVICE_SHA });
  assert.deepEqual(carry.owed_migrations, OWED_MIGRATION_IDS);
  // The second gate line proves the advanced journal, not the truncated one.
  assert.match(stdout, /"gate":"schema-boundary","result":"compatible".*"applied":\{"schema_version":22,"journal_length":26\}/);
  // The stack reads the shared helper makes are the released environment's facts.
  for (const stack of [BASE_STACK, EGRESS_STACK, AGENT_STACK]) {
    assert.ok(calls.some((call) => call.key === 'cloudformation/describe-stacks'
      && call.args.includes(stack)), `the migrate preconditions read ${stack}`);
  }
});

test('every other refusal and a manual dispatch launch no migration task and synthesise nothing', async () => {
  const divergence = structuredClone(LIVE_SCHEMA_READ);
  divergence.applied[5].hash = 'f'.repeat(64);
  const beyond = structuredClone(LIVE_SCHEMA_READ);
  beyond.applied.push({ id: 134, tag: '0026_newer_fly',
    created_at: beyond.applied.at(-1).created_at + 1000, hash: 'f'.repeat(64) });
  const unproven = structuredClone(LIVE_SCHEMA_READ);
  unproven.applied_schema_version = null;
  const invalidAsset = Buffer.from(`${JSON.stringify({ ...JSON.parse(SCHEMA_ASSET_BYTES.toString('utf8')),
    minimum_version: 23 })}\n`);
  const cases = [
    { label: 'journal-entry-differs', read: divergence },
    { label: 'applied-beyond-release', read: beyond },
    { label: 'live-version-unproven', read: unproven },
    { label: 'asset-invalid', read: LIVE_SCHEMA_READ, assetBytes: invalidAsset },
    { label: 'reader failure exit 6', read: LIVE_SCHEMA_READ, probes: [verifyTask(6)] },
    // The same owed boundary on a hand dispatch: the read-only gate refuses and
    // names the migrate dispatch, and this run launches nothing.
    { label: 'manual dispatch', read: OWED_SCHEMA_READ, env: env() },
  ];
  for (const entry of cases) {
    const { io, calls, oneShots } = fakeIo();
    const schema = gatedSchema([entry.read], { probes: entry.probes, assetBytes: entry.assetBytes });
    let synthesized = 0;
    await assert.rejects(deploy({ env: entry.env ?? chainEnv(), release, io, schemaGate: schema.gate,
      synthesize: async () => { synthesized += 1; return SYNTHESIZED; }, health: HEALTH, bake: BAKE }),
    (error) => error instanceof SchemaBoundaryError, entry.label);
    assert.equal(oneShots.length, 0, `${entry.label}: no migration task`);
    assert.equal(synthesized, 0, `${entry.label}: no synthesis`);
    assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false, `${entry.label}: no change set`);
    assert.equal(schema.calls.length, 1, `${entry.label}: one boundary read, no re-read`);
  }
});

test('a failed migration task ends the run before synthesis and the summary states what ran', async () => {
  await withSummary(async (summary) => {
    const failure = new Error('One-shot execution failed; preserve task resources and inspect redacted run evidence');
    const { io, calls, oneShots } = fakeIo({ oneShotError: failure });
    const schema = gatedSchema([OWED_SCHEMA_READ, LIVE_SCHEMA_READ]);
    let synthesized = 0;
    await assert.rejects(deploy({ env: chainEnv({ GITHUB_STEP_SUMMARY: summary }), release, io,
      schemaGate: schema.gate, synthesize: async () => { synthesized += 1; return SYNTHESIZED; },
      health: HEALTH, bake: BAKE }), /One-shot execution failed/);
    assert.deepEqual(oneShots, [{ role: 'migrate', revision: { digest: IMAGE_DIGEST, commit: SERVICE_SHA } }]);
    assert.equal(schema.calls.length, 1, 'a failed migration adds no re-read');
    assert.equal(synthesized, 0, 'no synthesis after a failed migration');
    assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false, 'no change set');
    const text = await readFile(summary, 'utf8');
    assert.match(text, /beta-anywear-migrate task ran in this run/);
    assert.match(text, /applied journal may have advanced/);
    assert.match(text, /no change set exists/);
    assert.match(text, /beta-anywear-migrate\/OneShot\/<task-id>/);
  });
});

test('a re-read that still refuses ends the run before synthesis with the stage-aware message and summary', async () => {
  await withSummary(async (summary) => {
    const { io, calls, oneShots } = fakeIo();
    const schema = gatedSchema([OWED_SCHEMA_READ, OWED_SCHEMA_READ]);
    let synthesized = 0;
    let raised;
    await assert.rejects(deploy({ env: chainEnv({ GITHUB_STEP_SUMMARY: summary }), release, io,
      schemaGate: schema.gate, synthesize: async () => { synthesized += 1; return SYNTHESIZED; },
      health: HEALTH, bake: BAKE }), (error) => { raised = error; return error instanceof SchemaBoundaryError; });
    assert.equal(raised.reason, 'below-minimum-version');
    assert.equal(schema.calls.length, 2);
    assert.equal(schema.calls[1].stage, SCHEMA_GATE_STAGE_AFTER_CARRY_FORWARD);
    assert.match(raised.message, /the beta-anywear-migrate task ran in this run/);
    assert.match(raised.message, /the applied journal may have advanced/);
    assert.match(raised.message, /no change set exists/);
    assert.equal(raised.message.includes('nothing was synthesised or changed'), false,
      'the re-read does not claim nothing ran');
    assert.deepEqual(oneShots, [{ role: 'migrate', revision: { digest: IMAGE_DIGEST, commit: SERVICE_SHA } }]);
    assert.equal(synthesized, 0, 'no synthesis after a still-refusing re-read');
    assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false, 'no change set');
    const text = await readFile(summary, 'utf8');
    assert.match(text, /beta-anywear-migrate task ran in this run/);
    assert.match(text, /applied journal may have advanced/);
    assert.match(text, /no change set exists/);
    assert.match(text, /beta-anywear-migrate\/OneShot\/<task-id>/);
  });
});

test('a stopped Beta refuses the carry-forward before launch and the summary never claims the task ran', async () => {
  await withSummary(async (summary) => {
    const { io, calls, oneShots } = fakeIo({ egressStack: null });
    const schema = gatedSchema([OWED_SCHEMA_READ]);
    let synthesized = 0;
    await assert.rejects(deploy({ env: chainEnv({ GITHUB_STEP_SUMMARY: summary }), release, io,
      schemaGate: schema.gate, synthesize: async () => { synthesized += 1; return SYNTHESIZED; },
      health: HEALTH, bake: BAKE }),
    /migrate requires AnyWearEgressStack-beta; Beta is stopped, run its start sequence/);
    assert.equal(oneShots.length, 0, 'the stack precondition refuses before the task is registered');
    assert.equal(schema.calls.length, 1);
    assert.equal(synthesized, 0);
    assert.equal(calls.some((call) => call.key === 'cdk/deploy'), false);
    const text = await readFile(summary, 'utf8');
    assert.match(text, /^The schema carry-forward refused before any beta-anywear-migrate task was registered/m);
    assert.equal(text.includes('task ran in this run'), false, 'the summary must not claim a task ran');
    assert.match(text, /no change set exists/);
  });
});

// Issue #421: the admission predicate itself. It is the exact four-part rule: the
// operation, the entry event, the gate's own error with at least one violation, and
// a validated asset. It is exercised end to end by the cases above and pinned here.
test('the carry-forward predicate admits only the deploy chain\'s owed, asset-valid refusal', () => {
  const violated = (reasons) => reasons.map((reason) => ({ reason, expected: 'both sides', observed: 'both sides' }));
  const admitted = { ...env(), DELIVERY_TRIGGER: 'deploy' };
  const owed = new SchemaBoundaryError('below-minimum-version', 'the owed boundary',
    violated(['below-minimum-version', 'below-minimum-migration-count']),
    { asset_valid: true, owed_migrations: OWED_MIGRATION_IDS });
  assert.equal(schemaCarryForwardAdmitted(owed, admitted), true);
  // Every other entry event, every other operation and an absent trigger refuse.
  assert.equal(schemaCarryForwardAdmitted(owed, { ...admitted, DELIVERY_TRIGGER: 'manual' }), false);
  assert.equal(schemaCarryForwardAdmitted(owed, { ...admitted, DELIVERY_TRIGGER: 'publish' }), false);
  assert.equal(schemaCarryForwardAdmitted(owed, { ...admitted, DELIVERY_TRIGGER: undefined }), false);
  assert.equal(schemaCarryForwardAdmitted(owed, { ...admitted, INFRA_OPERATION: 'migrate' }), false);
  // An unvalidated asset, no violation, another reason and a non-gate error refuse.
  assert.equal(schemaCarryForwardAdmitted(new SchemaBoundaryError('below-minimum-version', 'x',
    violated(['below-minimum-version']), { asset_valid: false }), admitted), false);
  assert.equal(schemaCarryForwardAdmitted(new SchemaBoundaryError('below-minimum-version', 'x', [], {
    asset_valid: true }), admitted), false);
  for (const reason of ['journal-entry-differs', 'applied-beyond-release', 'live-version-unproven',
    'asset-invalid', 'reader-failed', 'reader-unavailable']) {
    assert.equal(schemaCarryForwardAdmitted(new SchemaBoundaryError(reason, 'x', violated([reason]),
      { asset_valid: true }), admitted), false, reason);
  }
  assert.equal(schemaCarryForwardAdmitted(new Error('not the gate'), admitted), false);
});

test('the runOperation deploy-runtime branch wires the shared release migration helper', async () => {
  // The wiring is a real risk: a production branch that forgot to pass the helper
  // would silently skip the migration. This drives `runOperation` itself, with only
  // the gate's transport injected, and observes the one-shot launch.
  const { io, calls, oneShots } = fakeIo();
  const schema = gatedSchema([OWED_SCHEMA_READ, LIVE_SCHEMA_READ]);
  const createIo = async (_environment, { changedStacks }) => { io.changedStacks = changedStacks; return io; };
  await runOperation(operationEnv({ DELIVERY_TRIGGER: 'deploy',
    DISPATCHED_BY: 'https://github.com/anywear-ai/AnyWear-Service/actions/runs/123' }), {
    createIo,
    deployRuntimeDependencies: { schemaGate: schema.gate, synthesize: async () => SYNTHESIZED,
      health: HEALTH, bake: BAKE },
  });
  assert.deepEqual(oneShots, [{ role: 'migrate', revision: { digest: IMAGE_DIGEST, commit: SERVICE_SHA } }],
    'the deploy-runtime branch launches the release migration');
  assert.equal(schema.calls.length, 2, 'the boundary is read twice through the real branch');
  assert.ok(calls.some((call) => call.key === 'cdk/deploy'), 'the change set is created after the re-read');
});


test('a converged stack records an empty change set, executes nothing and returns the deployed identity', async () => {
  const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
    StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
  let gateOptions;
  const deployment = await deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE,
    schemaGate: async (options) => { gateOptions = options; return { result: 'compatible' }; } });
  assert.deepEqual(deployment, { service_sha: SERVICE_SHA, image_digest: IMAGE_DIGEST,
    minimum_client_version: 0, template_sha256: SYNTHESIZED.normalised_sha256 });
  // Issue #194: the gate runs on the release identity and the revision the
  // pre-state parameters pin.
  assert.deepEqual(gateOptions.release, { releaseTag: release.releaseTag, serviceCommit: SERVICE_SHA,
    imageDigest: IMAGE_DIGEST });
  assert.deepEqual(gateOptions.deployedRevision, { serviceCommit: SERVICE_SHA, imageDigest: IMAGE_DIGEST });
  assert.equal(calls.some((call) => call.args?.includes('execute-change-set')), false, 'a converged no-op executes nothing');
  assert.ok(calls.some((call) => call.args?.includes('delete-change-set')));
});

// Issue #195 blocking fix: `deploy-runtime` must hand the bake the four queue
// URLs and the cluster name from the 39-name stage-contract read. A queue name
// makes every `sqs get-queue-attributes --queue-url` read fail at Deployment, so
// the gate can never pass and the run fails.
test('the bake receives the contract queue URLs and cluster, not hardcoded names', async () => {
  const { io } = fakeIo({ changeSet: { Status: 'FAILED',
    StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
  const captured = capturingBake();
  await deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED, health: HEALTH,
    bake: captured.bake });
  assert.equal(captured.baked.length, 1);
  const options = captured.baked[0];
  assert.deepEqual(options.queueUrls, {
    vto: QUEUE_URLS['/anywear/beta/vto_queue_url'],
    auto_tagging: QUEUE_URLS['/anywear/beta/auto_tagging_queue_url'],
    vto_dlq: QUEUE_URLS['/anywear/beta/vto_dlq_url'],
    auto_tagging_dlq: QUEUE_URLS['/anywear/beta/auto_tagging_dlq_url'],
  });
  for (const [purpose, url] of Object.entries(options.queueUrls)) {
    assert.match(url, /^https:\/\/sqs\.[a-z0-9.-]+\/\d{12}\/[A-Za-z0-9_.-]+$/, purpose);
  }
  assert.equal(options.cluster, 'beta-anywear');
  // The bake still selects the CloudWatch QueueName dimensions by name; the
  // contract read supplies the URLs and the cluster, and nothing in the
  // operation hardcodes an account, region or queue URL.
  const source = readFileSync('scripts/lib/runtime-deploy.mjs', 'utf8');
  assert.equal(/beta-anywear-vto'|sqs\.ap-east-1\.amazonaws\.com/.test(source), false);
});

// Issue #195 acceptance: a converged release's only change is the CDKMetadata
// Analytics payload, which the declared normalisation drops. It must execute
// nothing, delete the change set, and let the operation continue to read back and
// bake.
test('a CDKMetadata-only change set is converged: it executes nothing and is deleted', async () => {
  const { io, calls } = fakeIo({ changeSet: { Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
    changeRow('Modify', { logicalId: 'CDKMetadata', resourceType: 'AWS::CDK::Metadata', replacement: 'Conditional' })] } });
  const deployment = await deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE });
  assert.equal(deployment.template_sha256, SYNTHESIZED.normalised_sha256);
  assert.equal(deployment.service_sha, SERVICE_SHA);
  assert.equal(calls.some((call) => call.args?.includes('execute-change-set')), false, 'the diagnostic delta executes nothing');
  assert.ok(calls.some((call) => call.args?.includes('delete-change-set')), 'the diagnostic-only change set is deleted');
  const deleteIndex = calls.findIndex((call) => call.args?.includes('delete-change-set'));
  assert.equal(calls.slice(deleteIndex + 1).some((call) => call.args?.includes('describe-change-set')), false,
    'the operation does not depend on describing the deleted change set');
});

// Issue #195 acceptance: a change-set execute failure leaves a failed run, and the
// bake never runs.
test('a change-set execute failure fails the run before the bake', async () => {
  const { io, calls } = fakeIo({ runtime: liveStack({ identityUnchanged: false }),
    changeSet: { Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
      changeRow('Add', { logicalId: 'BetaReleaseChange', resourceType: 'AWS::S3::Bucket' })] },
    executeError: Object.assign(new Error('An error occurred (AccessDenied) when calling the ExecuteChangeSet operation'), {
      stderr: 'An error occurred (AccessDenied)' }) });
  const captured = capturingBake();
  await assert.rejects(deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: captured.bake }), /AccessDenied/);
  assert.ok(calls.some((call) => call.args?.includes('execute-change-set')));
  assert.equal(captured.baked.length, 0, 'the bake never runs after a failed execution');
});

// Issue #336: a failed bake writes one labelled line per failing signal, then
// throws the count summary. This pattern is the line grammar, not a copy of any
// one signal's text.
const RECORD_LINE = /^[a-z0-9_]+ state=(breaching|insufficient) value=\S+ threshold=\S+ target=.+$/;
const recordLines = (stdout) => stdout.split('\n').filter((line) => RECORD_LINE.test(line));

test('a breaching or insufficient-data bake fails the run', async () => {
  const healthy = gateBlock();
  const breaching = { ...healthy, result: 'failed', signals: healthy.signals.map((signal, index) => (index === 3
    ? { ...signal, state: 'breaching', exceptions: ['vto oldest-message age 151s exceeds 150s'] }
    : signal)) };
  const insufficient = failedGate({ stage: 'beta', cluster: 'beta-anywear',
    logGroup: '/anywear/beta/worker', serviceSha: SERVICE_SHA, imageDigest: IMAGE_DIGEST });
  assert.equal(insufficient.result, 'failed');
  assert.ok(insufficient.signals.every((signal) => signal.state === 'insufficient'));
  const cases = [
    ['breaching', breaching, 1, 'The 300-second bake failed (1 of 6 signals): sqs_oldest_message_age'],
    ['insufficient', insufficient, 6,
      'The 300-second bake failed (6 of 6 signals): alb_5xx_rate, alb_p95_latency, ecs_running_not_desired, '
        + 'sqs_oldest_message_age, sqs_dlq_depth, outbox_oldest_age'],
  ];
  for (const [label, gate, count, summary] of cases) {
    const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
      StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
    let thrown;
    // Parse the printed record and the thrown summary: the failure message alone is
    // no longer the whole evidence, and the exact count belongs to the record.
    const captured = await captureStdout(() => assert.rejects(deploy({ env: env(), release, io,
      synthesize: async () => SYNTHESIZED, health: HEALTH, bake: async () => gate }),
    (error) => { thrown = error; return /The 300-second bake failed/.test(error.message); }, label));
    const lines = recordLines(captured.stdout);
    assert.equal(lines.length, count, label);
    for (const line of lines) assert.match(line, RECORD_LINE, label);
    assert.equal(thrown.message, summary, label);
    if (label === 'breaching') {
      assert.deepEqual(lines, ['sqs_oldest_message_age state=breaching '
        + 'value=vto_seconds=0,auto_tagging_seconds=0 threshold=max_seconds=150 '
        + 'target=vto=beta-anywear-vto,auto_tagging=beta-anywear-auto-tagging']);
    } else {
      assert.deepEqual(lines.map((line) => line.split(' ')[0]), [...DEPLOYMENT_GATE_SIGNAL_NAMES]);
      for (const line of lines) {
        assert.match(line, / value=null /, label);
        assert.match(line, / reason=The bake could not be evaluated$/, label);
      }
    }
    // A converged no-op still never executes a change set before a failed bake.
    assert.equal(calls.some((call) => call.args?.includes('execute-change-set')), false, label);
  }
});

test('a passing bake writes its unchanged eight-key result line', async () => {
  const { io } = fakeIo();
  const captured = await captureStdout(() => deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }));
  const objects = captured.stdout.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  const bakeLines = objects.filter((line) => line.gate === 'beta-anywear-deployment-bake');
  assert.equal(bakeLines.length, 1, 'the only beta-anywear-deployment-bake line is the passing result');
  const line = bakeLines[0];
  assert.deepEqual(Object.keys(line), ['gate', 'result', 'duration_seconds', 'probes_sent', 'service_sha',
    'image_digest', 'minimum_client_version', 'template_sha256']);
  assert.equal(line.gate, 'beta-anywear-deployment-bake');
  assert.equal(line.result, 'passed');
  assert.equal(line.duration_seconds, 300);
  assert.equal(line.probes_sent, 20);
  assert.equal(line.service_sha, SERVICE_SHA);
  assert.equal(line.image_digest, IMAGE_DIGEST);
  assert.equal(line.minimum_client_version, 0);
  assert.equal(line.template_sha256, SYNTHESIZED.normalised_sha256);
  const nonEmpty = captured.stdout.split('\n').filter((text) => text !== '');
  assert.equal(nonEmpty[nonEmpty.length - 1], JSON.stringify(line), 'the bake result is the last stdout line');
  assert.equal(recordLines(captured.stdout).length, 0, 'a passing bake writes no failure record');
});

test('an absent Runtime stack is an Add-only create that executes, and stop of an absent stack is a no-op', async () => {
  const { io, calls, setRuntime } = fakeIo({ runtime: null,
    changeSet: { Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
      changeRow('Add', { logicalId: 'ComputeRuntimeApiServiceD2475D0A', resourceType: 'AWS::ECS::Service' })] } });
  const deployment = await deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE });
  assert.equal(deployment.service_sha, SERVICE_SHA);
  assert.ok(calls.some((call) => call.args?.includes('execute-change-set')));

  setRuntime(undefined);
  assert.equal(await stopRuntime({ env: env({ INFRA_OPERATION: 'stop-runtime' }), io }), 'absent');
  assert.equal(calls.some((call) => call.key === 'cdk/destroy'), false);
});

test('the stage-input reader reads the reviewed 39 names in bounded batches', () => {
  assert.equal(RUNTIME_STAGE_INPUT_NAMES.length, 39);
  assert.equal(new Set(RUNTIME_STAGE_INPUT_NAMES).size, 39);
  assert.equal(RUNTIME_STAGE_INPUT_NAMES.includes('/anywear/beta/isolated_subnet_ids'), false);
  for (const name of ['/anywear/beta/api_base_url', '/anywear/beta/vlm_config_arn',
    '/anywear/beta/cloudfront_prefix_list_id', '/anywear/beta/qweather_api_host']) assert.ok(RUNTIME_STAGE_INPUT_NAMES.includes(name), name);
  const batches = runtimeStageInputBatches();
  assert.equal(batches.flat().length, 39);
  assert.ok(batches.every((batch) => batch.length <= 10));
  assert.deepEqual(batches.map((batch) => batch.length), [10, 10, 10, 9]);
  // Every queue URL and the cluster name are contract names inside that read.
  for (const name of Object.values(RUNTIME_QUEUE_URL_NAMES)) assert.ok(RUNTIME_STAGE_INPUT_NAMES.includes(name), name);
  assert.ok(RUNTIME_STAGE_INPUT_NAMES.includes(RUNTIME_ECS_CLUSTER_INPUT));
});

test('one contract read yields both the hashed stage inputs and the bake values', async () => {
  const { io } = fakeIo();
  const contract = await readRuntimeStageContract(io);
  assert.equal(contract.inputs.length, 39);
  assert.equal(contract.values.size, 39);
  assert.equal(contract.values.get('/anywear/beta/ecs_cluster_name'), 'beta-anywear');
  // The bake consumes the same read the schema-boundary gate compares, so the
  // queue URL bytes can never differ between the operation's reads and the gate's
  // transport.
  assert.deepEqual(runtimeBakeQueueUrls(contract.values), {
    vto: QUEUE_URLS['/anywear/beta/vto_queue_url'],
    auto_tagging: QUEUE_URLS['/anywear/beta/auto_tagging_queue_url'],
    vto_dlq: QUEUE_URLS['/anywear/beta/vto_dlq_url'],
    auto_tagging_dlq: QUEUE_URLS['/anywear/beta/auto_tagging_dlq_url'],
  });
  assert.equal(runtimeEcsClusterName(contract.values), 'beta-anywear');
  for (const row of contract.inputs) {
    assert.match(row.value_sha256, /^[a-f0-9]{64}$/, row.parameter);
  }
});

test('a deploy-runtime dispatch from the wrong source, workflow family, account or region fails before credentials', () => {
  const dispatch = { ...env(), GITHUB_REPOSITORY_ID: '1409047265', GITHUB_EVENT_NAME: 'workflow_dispatch',
    AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1', ENABLE_BETA_MUTATION: 'true',
    SERVICE_ARTIFACT_TAG: release.releaseTag, SERVICE_COMMIT: SERVICE_SHA };
  const inputs = validateOperationInputs(dispatch);
  assert.equal(inputs.operation, 'deploy-runtime');
  assert.deepEqual(inputs.service_release, { releaseTag: release.releaseTag, serviceCommit: SERVICE_SHA });
  // Another repository's dispatch cannot execute this operation, even with a
  // mutate.yml workflow ref: issue #266 compares the workflow ref against the
  // run's own full name, so a foreign repository matches no reviewed workflow.
  assert.throws(() => validateOperationInputs({ ...dispatch, GITHUB_REPOSITORY: 'git-malu/AnyWear-Service' }),
    /Operation is forbidden for this workflow family/);
  assert.throws(() => validateOperationInputs({ ...dispatch, GITHUB_REPOSITORY_ID: '1158460323' }),
    /Protected Infra main executor and activation required/);
  // Only reviewed main, and only a dispatch event, may run it.
  assert.throws(() => validateOperationInputs({ ...dispatch, GITHUB_REF: 'refs/heads/issue/195-release-slice-merge' }),
    /Protected Infra main executor and activation required/);
  assert.throws(() => validateOperationInputs({ ...dispatch, GITHUB_EVENT_NAME: 'push' }),
    /Protected Infra main executor and activation required/);
  // Wrong account, wrong region and the wrong workflow family fail closed.
  assert.throws(() => validateOperationInputs({ ...dispatch, AWS_ACCOUNT_ID: '111111111111' }), /Unexpected account\/region/);
  assert.throws(() => validateOperationInputs({ ...dispatch, AWS_REGION: 'us-east-1' }), /Unexpected account\/region/);
  assert.throws(() => validateOperationInputs({ ...dispatch,
    GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/runtime.yml@refs/heads/main' }),
  /Operation is forbidden for this workflow family/);
  // The sealed artifact identity is mandatory for this operation.
  assert.throws(() => validateOperationInputs({ ...dispatch, SERVICE_ARTIFACT_TAG: '' }),
    /deploy-runtime requires the explicit Service release tag/);
  assert.throws(() => validateOperationInputs({ ...dispatch, SERVICE_COMMIT: 'not-a-sha' }),
    /Service release source commit/);
});

// Review I-B1: `deploy-runtime` executes the change set itself, so the mutation has
// to be recorded at the point it happens — after `execute-change-set` returns and
// before the stack read-back, the ECS identity proof, `/health` and the bake. A
// landed update whose later gate refuses must still leave the one step-summary line
// that says "changed but unqualified"; a converged no-op must leave none.
const DELTA_CHANGE_SET = { Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [
  changeRow('Modify', { logicalId: 'ComputeRuntimeApiServiceD2475D0A', resourceType: 'AWS::ECS::Service' })] };

// The dispatch `validateOperationInputs` accepts for `deploy-runtime`, plus the step
// summary the operation's catch appends to.
const operationEnv = (overrides = {}) => ({ ...env(), GITHUB_REPOSITORY_ID: '1409047265', GITHUB_EVENT_NAME: 'workflow_dispatch',
  AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1', ENABLE_BETA_MUTATION: 'true',
  SERVICE_ARTIFACT_TAG: release.releaseTag, SERVICE_COMMIT: SERVICE_SHA, ...overrides });

async function withSummary(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'infra-runtime-summary-'));
  try {
    return await run(path.join(directory, 'summary.md'));
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('a bake refusal after the change set executed appends the changed-stack line and the owed-full line', async () => {
  await withSummary(async (summary) => {
    const { io, calls } = fakeIo({ runtime: liveStack({ identityUnchanged: false }), changeSet: DELTA_CHANGE_SET });
    const createIo = async (_environment, { changedStacks }) => { io.changedStacks = changedStacks; return io; };
    await assert.rejects(runOperation(operationEnv({ GITHUB_STEP_SUMMARY: summary }), {
      createIo,
      // Only the deploy's own collaborators are fake; the change-set judgement, the
      // mutation, the read-back and the gate ordering are the production ones.
      deployRuntimeDependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED, health: HEALTH,
        bake: async () => failedGate({ stage: 'beta', cluster: 'beta-anywear', logGroup: '/anywear/beta/worker',
          serviceSha: SERVICE_SHA, imageDigest: IMAGE_DIGEST }) },
    }), /The 300-second bake failed/);
    assert.ok(calls.some((call) => call.args?.includes('execute-change-set')), 'the change set executed first');
    const lines = (await readFile(summary, 'utf8')).trim().split('\n');
    // Issue #316: the landed-change line stays first, and the owed-`full` line
    // follows it in the same job.
    assert.equal(lines.length, 2, 'the changed-stack line and the owed-full line');
    assert.match(lines[0], /Infra operation deploy-runtime already changed AnyWearRuntimeStack-beta and did not complete/);
    assert.equal((lines[0].match(/AnyWearRuntimeStack-beta/g) ?? []).length, 1,
      'the Runtime stack is named exactly once');
    assert.match(lines[1], /No gate run was dispatched/);
    assert.match(lines[1], /still owes a `full`/);
    // Issue #363: the corrected gate preflight refuses a `dispatched_by` run URL on
    // a dispatch a person created, so the line sends an empty one and names the
    // queued `schedule.yml` alternative instead.
    assert.match(lines[1], /trigger=release-gate/);
    assert.match(lines[1], /dispatched_by`? (left )?empty/i);
    assert.match(lines[1], /schedule\.yml/);
    assert.match(lines[1], /@<actor>/);
    assert.doesNotMatch(lines[1], /dispatched_by=https:\/\//);
    assert.deepEqual(io.changedStacks, [RUNTIME_STACK], 'the landed mutation is recorded once');
  });
});

test('a converged deploy-runtime appends no changed-stack summary line', async () => {
  await withSummary(async (summary) => {
    const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
      StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
    const createIo = async (_environment, { changedStacks }) => { io.changedStacks = changedStacks; return io; };
    await runOperation(operationEnv({ GITHUB_STEP_SUMMARY: summary }), {
      createIo,
      deployRuntimeDependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED, health: HEALTH,
        bake: BAKE },
    });
    assert.equal(calls.some((call) => call.args?.includes('execute-change-set')), false,
      'a converged no-op executes nothing');
    const lines = (await readFile(summary, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, 'only the completed-operation line');
    assert.match(lines[0], /Infra operation deploy-runtime; source a{40}\./);
    assert.equal(lines[0].includes('already changed'), false);
    assert.deepEqual(io.changedStacks, [], 'a converged no-op records no changed stack');
  });
});

test('the executed change set is recorded as changed before the stack read-back can fail', async () => {
  const { io } = fakeIo({ runtime: liveStack({ identityUnchanged: false }), changeSet: DELTA_CHANGE_SET,
    postExecuteRuntime: { ...liveStack(), StackStatus: 'ROLLBACK_IN_PROGRESS' } });
  await assert.rejects(deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }),
    /ended in ROLLBACK_IN_PROGRESS/);
  assert.deepEqual(io.changedStacks, [RUNTIME_STACK]);
});

// Issue #254 acceptance: the edge repair runs after the Runtime stack is terminal
// and its ECS identities are proven, and before the run's `/health` read. A stale
// recorded origin is one pinned previous-template write; an equal origin writes
// nothing and logs nothing; a failed write ends the run red naming the edge and
// reads no `/health`; a Base template without the parameter is refused by name
// before any Base mutation.
async function captureStdout(run, onWrite) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { const text = String(chunk); chunks.push(text); onWrite?.(text); return true; };
  try { return { value: await run(), stdout: chunks.join('') }; }
  finally { process.stdout.write = original; }
}

const baseStackReads = (calls) => calls.filter((call) => call.key === 'cloudformation/describe-stacks'
  && call.args?.[call.args.indexOf('--stack-name') + 1] === BASE_STACK).length;

test('the pinned Base origin update reuses the previous template and only the one parameter', () => {
  assert.deepEqual(apiOriginUpdateArguments(API_ORIGIN_NEW), ['cloudformation', 'update-stack',
    '--stack-name', BASE_STACK, '--use-previous-template',
    '--parameters', 'ParameterKey=BootstrapVersion,UsePreviousValue=true',
    `ParameterKey=ApiOriginDomainName,ParameterValue=${API_ORIGIN_NEW}`,
    '--capabilities', 'CAPABILITY_NAMED_IAM']);
  for (const value of ['', 'not a domain', ` ${API_ORIGIN_NEW}`, undefined]) {
    assert.throws(() => apiOriginUpdateArguments(value), /Invalid API origin DNS name/, String(value));
  }
});

// A Runtime change that leaves the Base origin stale: the start's own run repairs
// it. The `postExecuteRuntime` fixture carries the new load balancer, so the write
// is the one a cold start needs.
function staleOriginSurface(options = {}) {
  return fakeIo({ runtime: liveStack({ identityUnchanged: false, origin: API_ORIGIN_NEW }),
    postExecuteRuntime: liveStack({ origin: API_ORIGIN_NEW }), changeSet: DELTA_CHANGE_SET, ...options });
}

test('a stale Base origin parameter is written exactly once before /health', async () => {
  const { io, calls } = staleOriginSurface({ updateDelays: 1 });
  let healthReads = 0;
  let updateLandedBeforeHealth;
  const captured = await captureStdout(() => deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED,
    health: async () => {
      healthReads += 1;
      updateLandedBeforeHealth = calls.some((call) => call.args?.[1] === 'update-stack');
      return 0;
    },
    bake: BAKE }));
  const updates = calls.filter((call) => call.args?.[1] === 'update-stack');
  assert.equal(updates.length, 1, 'exactly one Base-stack call');
  assert.equal(updates[0].session, 'deploy', 'the write runs through the deploy session');
  assert.deepEqual(updates[0].args, ['cloudformation', 'update-stack', '--stack-name', BASE_STACK,
    '--use-previous-template', '--parameters', 'ParameterKey=BootstrapVersion,UsePreviousValue=true',
    `ParameterKey=ApiOriginDomainName,ParameterValue=${API_ORIGIN_NEW}`,
    '--capabilities', 'CAPABILITY_NAMED_IAM']);
  assert.equal(healthReads, 1);
  assert.equal(updateLandedBeforeHealth, true, 'the origin write lands before /health is read');
  assert.match(captured.stdout, new RegExp(`api_origin_repointed ${API_ORIGIN_OLD} -> ${API_ORIGIN_NEW}`));
  // The Runtime change set and the Base parameter write are both landed changes.
  assert.deepEqual(io.changedStacks, [RUNTIME_STACK, BASE_STACK]);
  assert.ok(baseStackReads(calls) >= 3, 'the repair re-reads and polls the Base stack');
});

test('the repair poll does not accept the pre-update terminal read', async () => {
  // The first post-update read still describes the old `UPDATE_COMPLETE` state
  // with the pre-update `LastUpdatedTime`; only the read whose timestamp moved
  // ends the poll.
  const { io, calls } = staleOriginSurface({ updateStaleReads: 1, updateDelays: 1 });
  let healthReads = 0;
  const captured = await captureStdout(() => deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED,
    health: async () => { healthReads += 1; return 0; }, bake: BAKE }));
  assert.equal(calls.filter((call) => call.args?.[1] === 'update-stack').length, 1);
  assert.equal(healthReads, 1);
  assert.match(captured.stdout, new RegExp(`api_origin_repointed ${API_ORIGIN_OLD} -> ${API_ORIGIN_NEW}`));
  // start read + repair read + stale read + in-progress read + updated read.
  assert.ok(baseStackReads(calls) >= 5, `the poll kept reading past the stale read (${baseStackReads(calls)})`);
});

test('an equal Base origin parameter writes nothing and proceeds to /health', async () => {
  const { io, calls } = fakeIo({ changeSet: { Status: 'FAILED',
    StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } });
  let healthReads = 0;
  const captured = await captureStdout(() => deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED,
    health: async () => { healthReads += 1; return 0; }, bake: BAKE }));
  assert.equal(calls.some((call) => call.args?.[1] === 'update-stack'), false, 'no AWS write');
  assert.equal(healthReads, 1);
  assert.equal(captured.stdout.includes('api_origin_repointed'), false, 'no origin line');
  assert.deepEqual(io.changedStacks, [], 'the Base stack LastUpdatedTime is untouched');
});

test('a failed Base origin update ends the run red naming the edge and reads no /health', async () => {
  const cases = [
    ['CLI refusal', { updateError: Object.assign(
      new Error('An error occurred (AccessDenied) when calling the UpdateStack operation'),
      { stderr: 'An error occurred (AccessDenied)' }) }, false,
    /Beta edge origin was not written: cloudformation update-stack failed on AnyWearPlatformStack-beta \(ApiOriginDomainName\); \/health was not read/],
    // Deliberate divergence from the finding's wording: an accepted update that
    // rolls back is still a landed Base-stack update (CloudFormation started it),
    // so the change is recorded — exactly as the Runtime stack is recorded at
    // execute-change-set acceptance before `waitForTerminalStack`.
    ['rollback', { updateRollback: true }, true,
      /Beta edge origin was not written: AnyWearPlatformStack-beta's ApiOriginDomainName update to beta-anywear-api-1554590841\.ap-east-1\.elb\.amazonaws\.com ended in UPDATE_ROLLBACK_COMPLETE; \/health was not read/],
  ];
  for (const [label, options, recordsBaseChange, pattern] of cases) {
    const { io } = staleOriginSurface(options);
    let healthReads = 0;
    await assert.rejects(deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED,
      health: async () => { healthReads += 1; return 0; }, bake: BAKE }), pattern, label);
    assert.equal(healthReads, 0, `${label}: /health is not read`);
    assert.equal(io.changedStacks.includes(BASE_STACK), recordsBaseChange, recordsBaseChange
      ? `${label}: the accepted write is recorded`
      : `${label}: a refused call records no Base change`);
  }
});

// Issue #254 review: an accepted write whose poll cannot verify the stack is a
// landed Base change, and the failure must name the edge instead of polling to
// the deadline. A thrown read and a CloudFormation-absent read both take that path.
test('an accepted Base origin write whose poll read fails records the change and names the edge', async () => {
  const throttled = Object.assign(
    new Error('An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded'),
    { stderr: 'aws: [ERROR]: An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded' });
  const { io } = staleOriginSurface({ pollReadError: throttled });
  let healthReads = 0;
  await assert.rejects(deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED,
    health: async () => { healthReads += 1; return 0; }, bake: BAKE }),
  /The Beta edge origin was not verified: ApiOriginDomainName was set to beta-anywear-api-1554590841\.ap-east-1\.elb\.amazonaws\.com but reading AnyWearPlatformStack-beta failed \(An error occurred \(Throttling\)/);
  assert.equal(healthReads, 0, '/health is not read');
  assert.ok(io.changedStacks.includes(BASE_STACK), 'the accepted write is recorded');
});

test('a post-update read that reports the Base stack absent records the change and names the edge', { timeout: 10_000 }, async () => {
  const { io } = staleOriginSurface({ pollAbsent: true });
  let healthReads = 0;
  await assert.rejects(deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED,
    health: async () => { healthReads += 1; return 0; }, bake: BAKE }),
  /The Beta edge origin was not verified: ApiOriginDomainName was set to beta-anywear-api-1554590841\.ap-east-1\.elb\.amazonaws\.com but AnyWearPlatformStack-beta is absent after the origin write; \/health was not read/);
  assert.equal(healthReads, 0, '/health is not read');
  assert.ok(io.changedStacks.includes(BASE_STACK), 'the accepted write is recorded');
});

test('a Base stack that does not declare ApiOriginDomainName is refused by name before mutating', async () => {
  const { io, calls } = fakeIo({
    base: baseStackFixture({ parameters: [{ ParameterKey: 'BootstrapVersion', ParameterValue: '7' }] }),
    changeSet: { Status: 'FAILED',
      StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." },
  });
  let healthReads = 0;
  await assert.rejects(deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED,
    health: async () => { healthReads += 1; return 0; }, bake: BAKE }),
  /AnyWearPlatformStack-beta does not declare the ApiOriginDomainName parameter, so the Beta edge origin cannot be written; one deploy-platform installs it/);
  assert.equal(calls.some((call) => call.args?.[1] === 'update-stack'), false);
  assert.equal(healthReads, 0);
  assert.deepEqual(io.changedStacks, []);
});

// Issue #254: the parameter write is a landed change, so a run that fails after
// it must name the Base stack in its one "changed but unqualified" summary line.
test('a /health refusal after the Base origin write names both changed stacks', async () => {
  await withSummary(async (summary) => {
    const { io } = staleOriginSurface({ updateDelays: 1 });
    const createIo = async (_environment, { changedStacks }) => { io.changedStacks = changedStacks; return io; };
    await assert.rejects(runOperation(operationEnv({ GITHUB_STEP_SUMMARY: summary }), {
      createIo,
      deployRuntimeDependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED,
        health: async () => { throw new Error('The deployed /health did not identify the release'); },
        bake: BAKE },
    }), /did not identify the release/);
    const lines = (await readFile(summary, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2, 'the changed-stack line and the owed-full line');
    assert.match(lines[0], /Infra operation deploy-runtime already changed AnyWearRuntimeStack-beta, AnyWearPlatformStack-beta and did not complete/);
    assert.match(lines[1], /No gate run was dispatched/,
      'the Runtime stack changed, so the commit owes the qualification line');
  });
});

// Issue #221: the ECS identity proof's verdict. A passed proof writes one JSON
// line to the deploy step log, before the edge repair, `/health` and the bake; a
// refused proof or an earlier refusal writes none, and a later gate's refusal
// keeps the line because it states what the proof proved, not that the run
// succeeded.
const IDENTITY_FIELDS = ['service_arn', 'task_definition_arn', 'task_definition_sha256',
  'task_definition_image', 'release_image_digest'];
// The emitted object starts with this prefix. The test runner writes its own
// serialized report chunks through `process.stdout` too, so a captured stream is
// not guaranteed to be cleanly line-separated; each object is extracted from its
// prefix to the end of its newline-terminated line instead.
const IDENTITY_PREFIX = `{"gate":"${ECS_IDENTITY_EVENT}"`;
function identityLines(stdout) {
  const found = [];
  let index = stdout.indexOf(IDENTITY_PREFIX);
  while (index !== -1) {
    const end = stdout.indexOf('\n', index);
    assert.notEqual(end, -1, 'the identity line is newline-terminated');
    found.push(JSON.parse(stdout.slice(index, end)));
    index = stdout.indexOf(IDENTITY_PREFIX, end + 1);
  }
  return found;
}

function identityLine(stdout) {
  const lines = identityLines(stdout);
  assert.equal(lines.length, 1, 'exactly one beta-anywear-ecs-identity line');
  return lines[0];
}

// Issue #316: an unmet steady-state proof writes one structured line before it
// throws. The prefix is the event name, so a refusal and a success are separable in
// the same captured stream.
const UNMET_PREFIX = `{"gate":"${ECS_STEADY_STATE_EVENT}"`;
function unmetLines(stdout) {
  const found = [];
  let index = stdout.indexOf(UNMET_PREFIX);
  while (index !== -1) {
    const end = stdout.indexOf('\n', index);
    assert.notEqual(end, -1, 'the unmet line is newline-terminated');
    found.push(JSON.parse(stdout.slice(index, end)));
    index = stdout.indexOf(UNMET_PREFIX, end + 1);
  }
  return found;
}

// A clock the proof advances through `io.sleep`, so a rollout can be observed at
// the incident's own timings.
function advancingClock(startMs, stepMs = ECS_POLL_MS) {
  let time = startMs;
  return { now: () => time, sleep: async () => { time += stepMs; } };
}

// The incident's timeline: `IN_PROGRESS` until ECS writes `COMPLETED` at
// 14:57:22.051Z, then `COMPLETED`. The reads are 15 s apart from 14:56:59Z, so the
// third read is the first one that sees the finished rollout.
const COMPLETED_MS = Date.parse('2026-11-15T14:57:22.051Z');
const incidentTimeline = () => {
  const settleAt = COMPLETED_MS;
  const snapshot = (rolloutState) => [ecsServiceFixture('api', { rolloutState }),
    ecsServiceFixture('worker', { rolloutState })];
  return { settleAt, reads: [snapshot('IN_PROGRESS'), snapshot('IN_PROGRESS'), snapshot('IN_PROGRESS')] };
};
function timelineReads(startMs, settleAtMs, { settledState = 'COMPLETED', count = 60 } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const at = startMs + index * ECS_POLL_MS;
    const state = at >= settleAtMs ? settledState : 'IN_PROGRESS';
    return [ecsServiceFixture('api', { rolloutState: state }), ecsServiceFixture('worker', { rolloutState: state })];
  });
}

test('a passed ECS identity proof writes one beta-anywear-ecs-identity line with the exact five fields per service and the settle facts', async () => {
  const { io, calls } = fakeIo();
  const captured = await captureStdout(() => deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }));
  const line = identityLine(captured.stdout);
  assert.deepEqual(Object.keys(line), ['gate', 'result', 'services', 'settle']);
  assert.equal(line.gate, ECS_IDENTITY_EVENT);
  assert.equal(line.gate, 'beta-anywear-ecs-identity');
  assert.equal(line.result, 'proven');
  // Issue #316: the success line states the window it settled inside and how many
  // reads it took, so the operator can tell "settled at once" from "settled late".
  assert.deepEqual(Object.keys(line.settle), ['window_seconds', 'poll_seconds', 'reads',
    'first_read_at', 'settled_at', 'waited_seconds']);
  assert.equal(line.settle.window_seconds, 600);
  assert.equal(line.settle.poll_seconds, 15);
  assert.equal(line.settle.reads, 1);
  assert.equal(line.settle.first_read_at, '2026-11-15T14:56:59.000Z');
  assert.equal(line.settle.waited_seconds, 0);
  assert.deepEqual(Object.keys(line.services).sort(), ['beta-anywear-api', 'beta-anywear-worker']);
  for (const purpose of ['api', 'worker']) {
    const name = `beta-anywear-${purpose}`;
    const service = ecsServiceFixture(purpose);
    const definition = TASK_DEFINITIONS[purpose];
    const entry = line.services[name];
    assert.deepEqual(Object.keys(entry), IDENTITY_FIELDS);
    assert.equal(entry.service_arn, service.serviceArn);
    assert.equal(entry.task_definition_arn, service.taskDefinition);
    assert.match(entry.task_definition_sha256, /^[a-f0-9]{64}$/);
    assert.equal(entry.task_definition_sha256, taskDefinitionContentHash(definition));
    assert.equal(entry.task_definition_image, definition.containerDefinitions[0].image);
    assert.ok(entry.task_definition_image.endsWith(`@${IMAGE_DIGEST}`));
    assert.equal(entry.release_image_digest, IMAGE_DIGEST);
  }
  // Built only from the proof's reads: one describe-services (the services were
  // already settled), then one describe-task-definition per service.
  assert.equal(calls.filter((call) => call.key === 'ecs/describe-services').length, 1);
  assert.equal(calls.filter((call) => call.key === 'ecs/describe-task-definition').length, 2);
  // The verdict is printed at the proof, before the bake's own line.
  assert.ok(captured.stdout.indexOf(IDENTITY_PREFIX) < captured.stdout.indexOf('beta-anywear-deployment-bake'));
});

test('the proof hands the settled deployment ids to the bake as its baseline', async () => {
  // The bake's per-sample deployment half compares against these ids, so a
  // deployment that starts during the bake cannot pass as this run's rollout.
  const { io } = fakeIo();
  const { baked, bake } = capturingBake();
  await deploy({ env: env(), release, io, synthesize: async () => SYNTHESIZED, health: HEALTH, bake });
  assert.equal(baked.length, 1, 'one bake per deploy');
  assert.deepEqual(baked[0].baselineDeploymentIds, { api: 'ecs-svc/api', worker: 'ecs-svc/worker' });
  // The declared bake inputs the gate already took are unchanged by the addition.
  assert.equal(baked[0].cluster, 'beta-anywear');
  assert.equal(baked[0].logGroup, '/anywear/beta/worker');
});

test('the incident\'s own timings settle on read 3 instead of refusing', async () => {
  // Run 43606836697 read the worker once at 14:56:59Z and threw; ECS wrote
  // `COMPLETED` at 14:57:22.051Z. With the 15-second poll the third read is the
  // first one after that instant, so the proof now passes instead of failing a
  // healthy rollout.
  const clock = advancingClock(ECS_FIRST_READ_MS);
  const { io, calls } = fakeIo({ clock, ecsReads: timelineReads(ECS_FIRST_READ_MS, COMPLETED_MS) });
  const captured = await captureStdout(() => deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }));
  const line = identityLine(captured.stdout);
  assert.equal(line.result, 'proven');
  assert.equal(line.settle.reads, 3);
  assert.equal(line.settle.first_read_at, '2026-11-15T14:56:59.000Z');
  assert.equal(line.settle.settled_at, '2026-11-15T14:57:29.000Z');
  assert.equal(line.settle.waited_seconds, 30);
  assert.equal(calls.filter((call) => call.key === 'ecs/describe-services').length, 3);
  assert.equal(unmetLines(captured.stdout).length, 0, 'a settled proof writes no unmet line');
});

// A refused proof is reached and throws: it writes exactly one unmet line, no
// identity line, and neither `/health` nor the bake runs afterwards. The ECS call
// being present is what separates "reached the proof and refused" from "never
// reached the proof".
async function refuseProof({ label, expectation, ...fixtures }) {
  const { io, calls } = fakeIo(fixtures);
  let healthReads = 0;
  let bakeReads = 0;
  const captured = await captureStdout(() => assert.rejects(deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED,
    health: async () => { healthReads += 1; return 0; },
    bake: async () => { bakeReads += 1; return gateBlock(); } }), expectation, label));
  assert.ok(calls.some((call) => call.key === 'ecs/describe-services'), `${label}: the proof was reached`);
  assert.equal(identityLines(captured.stdout).length, 0, `${label}: a refused proof writes no identity line`);
  assert.equal(healthReads, 0, `${label}: /health never runs`);
  assert.equal(bakeReads, 0, `${label}: the bake never runs`);
  const unmet = unmetLines(captured.stdout);
  assert.equal(unmet.length, 1, `${label}: the unmet line is the only line`);
  return unmet[0];
}

test('a service that is not ACTIVE refuses at once as service-not-active', async () => {
  const unmet = await refuseProof({ label: 'not ACTIVE',
    expectation: /The Runtime ECS service beta-anywear-api is not usable; condition service-not-active/,
    ecsServices: [{ ...ecsServiceFixture('api'), status: 'DRAINING' }, ecsServiceFixture('worker')] });
  assert.equal(unmet.condition, 'service-not-active');
  assert.equal(unmet.service, 'beta-anywear-api');
  assert.equal(unmet.poll_count, 1);
  assert.equal(unmet.window_seconds, 600);
  assert.equal(unmet.read_at, '2026-11-15T14:56:59.000Z');
  assert.equal(unmet.result, 'unmet');
});

test('a settled rollout below its desired count refuses at once as running-not-desired', async () => {
  const unmet = await refuseProof({ label: 'not at its desired count',
    expectation: /The Runtime ECS service beta-anywear-api is not at its desired count; condition running-not-desired/,
    ecsServices: [{ ...ecsServiceFixture('api'), runningCount: 0 }, ecsServiceFixture('worker')] });
  assert.equal(unmet.condition, 'running-not-desired');
  assert.equal(unmet.deployments[0].id, 'ecs-svc/api');
  assert.equal(unmet.deployments[0].rollout_state, 'COMPLETED');
  assert.equal(unmet.poll_count, 1, 'a completed deployment with a short count is not waited for');
});

test('a FAILED rollout refuses on the first read and carries the tasks\' exit codes', async () => {
  // ECS refuses a failed deployment at any age, so the proof does not wait for the
  // window: it writes the stopped task's own reason and exit code.
  const tasks = [
    { taskArn: 'arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/failed', lastStatus: 'STOPPED',
      healthStatus: 'UNKNOWN', desiredStatus: 'STOPPED', stoppedReason: 'Essential container in task exited',
      stoppedAt: '2026-11-15T14:54:30.000Z',
      containers: [{ name: 'worker', exitCode: 137, reason: 'OutOfMemoryError' }] },
  ];
  const unmet = await refuseProof({ label: 'failed rollout',
    expectation: /The Runtime ECS service beta-anywear-worker has a failed rollout; condition rollout-failed/,
    ecsServices: [ecsServiceFixture('api'),
      { ...ecsServiceFixture('worker'), deployments: [{ ...ecsDeploymentFixture('worker', 'FAILED'),
        rolloutStateReason: 'ECS deployment circuit breaker: tasks failed to start.' }] }],
    ecsTasks: tasks });
  assert.equal(unmet.condition, 'rollout-failed');
  assert.equal(unmet.deployments[0].id, 'ecs-svc/worker');
  assert.equal(unmet.deployments[0].rollout_state, 'FAILED');
  assert.equal(unmet.deployments[0].rollout_state_reason, 'ECS deployment circuit breaker: tasks failed to start.');
  assert.equal(unmet.tasks.length, 1);
  assert.equal(unmet.tasks[0].last_status, 'STOPPED');
  assert.equal(unmet.tasks[0].stopped_reason, 'Essential container in task exited');
  assert.deepEqual(unmet.tasks[0].containers, [{ name: 'worker', exit_code: 137, reason: 'OutOfMemoryError' }]);
  assert.equal(unmet.read_sequence.length, 1);
  assert.deepEqual(unmet.read_sequence[0].rollout_states,
    { 'beta-anywear-api': 'COMPLETED', 'beta-anywear-worker': 'FAILED' });
});

test('a rollout that never completes refuses as stalled past the window, naming its age', async () => {
  // The deployment was created at 14:53:12Z and the first read is at 14:56:59Z, so
  // the window closes at 15:03:12Z and the 26th read is the first one past it.
  const clock = advancingClock(ECS_FIRST_READ_MS);
  const unmet = await refuseProof({ label: 'stalled rollout',
    expectation: /The Runtime ECS service beta-anywear-api has not completed its rollout; condition rollout-stalled/,
    clock,
    ecsServices: [ecsServiceFixture('api', { rolloutState: 'IN_PROGRESS' }),
      ecsServiceFixture('worker', { rolloutState: 'IN_PROGRESS' })] });
  assert.equal(unmet.condition, 'rollout-stalled');
  assert.equal(unmet.poll_count, 26);
  assert.equal(unmet.rollout_age_seconds, 602);
  assert.equal(unmet.deployments[0].rollout_state, 'IN_PROGRESS');
  assert.ok(unmet.read_sequence.length <= 10, 'the read sequence keeps the last ten reads');
  assert.equal(unmet.read_sequence.at(-1).verdict, 'stalled');
});

test('a rollout that starts unsettled at its creation instant stops at the 41-read bound', async () => {
  // The first read is the deployment's own creation instant, so the 41st read lands
  // exactly on `createdAt + 600 s`: 41 reads, then the proof refuses as stalled.
  const created = new Date(ECS_FIRST_READ_MS).toISOString();
  const clock = advancingClock(ECS_FIRST_READ_MS);
  const unmet = await refuseProof({ label: 'window exhausted',
    expectation: /condition rollout-stalled/,
    clock,
    ecsServices: [{ ...ecsServiceFixture('api', { rolloutState: 'IN_PROGRESS' }),
      deployments: [{ ...ecsDeploymentFixture('api', 'IN_PROGRESS'), createdAt: created }] },
    { ...ecsServiceFixture('worker', { rolloutState: 'IN_PROGRESS' }),
      deployments: [{ ...ecsDeploymentFixture('worker', 'IN_PROGRESS'), createdAt: created }] }] });
  assert.equal(unmet.poll_count, 41);
  assert.equal(unmet.rollout_age_seconds, 600);
  assert.equal(unmet.read_at, '2026-11-15T15:06:59.000Z');
});

test('a DescribeServices error mid-poll fails closed and names the reads it took', async () => {
  const clock = advancingClock(ECS_FIRST_READ_MS);
  const reads = timelineReads(ECS_FIRST_READ_MS, COMPLETED_MS);
  const { io } = fakeIo({ clock, ecsReads: reads });
  // The first read succeeds, the second faults: the proof must not report a verdict
  // from a read it did not get.
  let calls = 0;
  const aws = io.aws;
  io.aws = async (args) => {
    if (args[1] === 'describe-services') {
      calls += 1;
      if (calls === 2) throw new Error('An error occurred (Throttling) when calling the DescribeServices operation');
    }
    return aws(args);
  };
  await assert.rejects(deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }),
  /The Runtime ECS steady-state read failed after 2 reads: An error occurred \(Throttling\)/);
});

test('a task definition without the release image digest refuses with the digest sentence and no unmet line', async () => {
  // The identity check runs after the services settle, so the window never covers
  // image identity: this refusal is reached with no ECS steady-state refusal line.
  const withoutReleaseDigest = `650880818323.dkr.ecr.ap-east-1.amazonaws.com/beta-anywear-service@sha256:${'0'.repeat(64)}`;
  const { io } = fakeIo({ taskDefinitions: { ...TASK_DEFINITIONS, api: { ...TASK_DEFINITIONS.api,
    containerDefinitions: [{ ...TASK_DEFINITIONS.api.containerDefinitions[0], image: withoutReleaseDigest }] } } });
  const captured = await captureStdout(async () => assert.rejects(deploy({ env: env(), release, io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }),
  /The deploys task definition for beta-anywear-api does not carry the deployed image digest/));
  assert.equal(unmetLines(captured.stdout).length, 0);
  assert.equal(identityLines(captured.stdout).length, 0);
});

test('a malformed or missing ECS service refuses with today\'s message and writes no line', async () => {
  await assert.rejects(deploy({ env: env(), release, io: fakeIo({ ecsServices: [ecsServiceFixture('api')] }).io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }),
  /The Runtime ECS services are not both deployed/);
  await assert.rejects(deploy({ env: env(), release,
    io: fakeIo({ ecsServices: [ecsServiceFixture('api'), ecsServiceFixture('api')] }).io,
    synthesize: async () => SYNTHESIZED, health: HEALTH, bake: BAKE }),
  /The Runtime ECS beta-anywear-worker identity is missing/);
});

// The real `runOperation` under `withSummary`, with its stdout captured. The
// observer records whether the step summary existed when the identity line was
// written: `runOperation` appends the completed-operation or changed-but-unqualified
// line only after `deployRuntime` resolves, so an absent file at that moment is the
// ordering assertion across the two surfaces.
async function runCapturedOperation(summary, { fixtures, dependencies, rejects }) {
  const { io, calls } = fixtures();
  const createIo = async (_environment, { changedStacks }) => { io.changedStacks = changedStacks; return io; };
  let summaryExistsAtIdentityLine = true;
  const captured = await captureStdout(async () => {
    const run = runOperation(operationEnv({ GITHUB_STEP_SUMMARY: summary }),
      { createIo, deployRuntimeDependencies: dependencies });
    if (rejects) await assert.rejects(run, rejects);
    else await run;
  }, (chunk) => { if (chunk.includes(ECS_IDENTITY_EVENT)) summaryExistsAtIdentityLine = existsSync(summary); });
  return { io, calls, stdout: captured.stdout, summaryExistsAtIdentityLine,
    summaryText: existsSync(summary) ? await readFile(summary, 'utf8') : '' };
}

test('a /health refusal after the proof keeps the identity line, ends red and appends one changed-but-unqualified summary line', async () => {
  await withSummary(async (summary) => {
    const result = await runCapturedOperation(summary, {
      fixtures: () => staleOriginSurface({ updateDelays: 1 }),
      dependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED,
        health: async () => { throw new Error('The deployed /health did not identify the release'); },
        bake: BAKE },
      rejects: /did not identify the release/,
    });
    assert.ok(result.calls.some((call) => call.key === 'ecs/describe-services'), 'the proof ran');
    assert.equal(identityLine(result.stdout).result, 'proven');
    assert.equal(result.summaryExistsAtIdentityLine, false, 'the identity line is written before the summary');
    const lines = result.summaryText.trim().split('\n');
    assert.equal(lines.length, 2, 'the changed-stack line and the owed-full line');
    assert.match(lines[0], /Infra operation deploy-runtime already changed AnyWearRuntimeStack-beta, AnyWearPlatformStack-beta and did not complete/);
    assert.match(lines[1], /No gate run was dispatched/);
    assert.ok(result.stdout.indexOf(IDENTITY_PREFIX) < result.stdout.indexOf('api_origin_repointed'),
      'the identity line is written before the edge repair');
  });
});

test('an edge-repair refusal after the proof keeps the identity line, ends red and appends one changed-but-unqualified summary line', async () => {
  await withSummary(async (summary) => {
    const result = await runCapturedOperation(summary, {
      fixtures: () => staleOriginSurface({ updateError: Object.assign(
        new Error('An error occurred (AccessDenied) when calling the UpdateStack operation'),
        { stderr: 'An error occurred (AccessDenied)' }) }),
      dependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED, health: HEALTH,
        bake: BAKE },
      rejects: /Beta edge origin was not written: cloudformation update-stack failed on AnyWearPlatformStack-beta \(ApiOriginDomainName\); \/health was not read/,
    });
    assert.equal(identityLine(result.stdout).result, 'proven');
    assert.equal(result.summaryExistsAtIdentityLine, false, 'the identity line is written before the summary');
    const lines = result.summaryText.trim().split('\n');
    assert.equal(lines.length, 2, 'the changed-stack line and the owed-full line');
    assert.match(lines[0], /Infra operation deploy-runtime already changed AnyWearRuntimeStack-beta and did not complete/);
    assert.equal(lines[0].includes(BASE_STACK), false, 'the refused Base write is not a changed stack');
    assert.match(lines[1], /No gate run was dispatched/);
  });
});

test('a 300-second bake refusal after the proof keeps the identity line, ends red and appends one changed-but-unqualified summary line', async () => {
  await withSummary(async (summary) => {
    const result = await runCapturedOperation(summary, {
      fixtures: () => fakeIo({ runtime: liveStack({ identityUnchanged: false }), changeSet: DELTA_CHANGE_SET }),
      dependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED, health: HEALTH,
        bake: async () => failedGate({ stage: 'beta', cluster: 'beta-anywear', logGroup: '/anywear/beta/worker',
          serviceSha: SERVICE_SHA, imageDigest: IMAGE_DIGEST }) },
      rejects: /The 300-second bake failed/,
    });
    assert.equal(identityLine(result.stdout).result, 'proven');
    assert.equal(result.summaryExistsAtIdentityLine, false, 'the identity line is written before the summary');
    const lines = result.summaryText.trim().split('\n');
    assert.equal(lines.length, 2, 'the changed-stack line and the owed-full line');
    assert.match(lines[0], /Infra operation deploy-runtime already changed AnyWearRuntimeStack-beta and did not complete/);
    assert.match(lines[1], /still owes a `full`/);
    // Issue #363: the same corrected instruction is pinned here, so the retired
    // `dispatched_by=<run URL>` remedy cannot return on this surface either.
    assert.match(lines[1], /trigger=release-gate/);
    assert.match(lines[1], /dispatched_by`? (left )?empty/i);
    assert.match(lines[1], /schedule\.yml/);
    assert.match(lines[1], /@<actor>/);
    assert.doesNotMatch(lines[1], /dispatched_by=https:\/\//);
  });
});

test('a schema-gate refusal before the proof calls no ECS API and leaves no identity line and no summary', async () => {
  await withSummary(async (summary) => {
    const { io, calls } = fakeIo();
    const createIo = async (_environment, { changedStacks }) => { io.changedStacks = changedStacks; return io; };
    let synthesized = 0;
    const captured = await captureStdout(async () => {
      await assert.rejects(runOperation(operationEnv({ GITHUB_STEP_SUMMARY: summary }), {
        createIo,
        deployRuntimeDependencies: { synthesize: async () => { synthesized += 1; return SYNTHESIZED; },
          health: HEALTH, bake: BAKE,
          schemaGate: async () => { throw new SchemaBoundaryError('asset-invalid', 'the sealed schema asset is not valid'); } },
      }), (error) => error instanceof SchemaBoundaryError && error.reason === 'asset-invalid');
    });
    assert.equal(calls.some((call) => call.key === 'ecs/describe-services'), false, 'the proof never ran');
    assert.equal(identityLines(captured.stdout).length, 0, 'no identity line');
    assert.equal(synthesized, 0, 'nothing after the gate ran');
    assert.deepEqual(io.changedStacks, [], 'nothing mutated');
    assert.equal(existsSync(summary), false, 'no summary line when nothing mutated');
  });
});

test('a converged deploy-runtime writes the identity line before the completed-operation summary line', async () => {
  await withSummary(async (summary) => {
    const result = await runCapturedOperation(summary, {
      fixtures: () => fakeIo({ changeSet: { Status: 'FAILED',
        StatusReason: "The submitted information didn't contain changes. Submit different information to create a change set." } }),
      dependencies: { schemaGate: SCHEMA_GATE, synthesize: async () => SYNTHESIZED, health: HEALTH,
        bake: BAKE },
    });
    assert.equal(result.calls.some((call) => call.args?.includes('execute-change-set')), false,
      'a converged no-op executes nothing');
    assert.equal(identityLine(result.stdout).result, 'proven');
    assert.equal(result.summaryExistsAtIdentityLine, false, 'the identity line is written before the summary');
    const lines = result.summaryText.trim().split('\n');
    assert.equal(lines.length, 1, 'only the completed-operation line');
    assert.match(lines[0], /Infra operation deploy-runtime; source a{40}\./);
    assert.equal(lines[0].includes('already changed'), false);
    assert.deepEqual(result.io.changedStacks, [], 'a converged no-op records no changed stack');
  });
});
