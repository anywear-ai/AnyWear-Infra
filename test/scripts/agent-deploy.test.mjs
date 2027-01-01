import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  deployAgent, agentCdkDeployArguments, AGENT_DEPLOY_PARAMETER_KEYS, judgeAgentChangeSet, readChatHealth,
  assertAgentModelTaskDefinition, assertAgentModelPolicy,
  readAgentCognitoParameters, assertAgentCognitoTaskDefinition, assertAgentCognitoTemplate,
  AGENT_COGNITO_PARAMETERS, AGENT_COGNITO_ENVIRONMENT_NAMES,
} from '../../scripts/lib/agent-deploy.mjs';
import { AGENT_MODEL_DECLARATION, agentModelEnvironment } from '../../lib/contracts.mjs';

// Issue #415: `deploy-agent`'s two load-bearing refusals.
//
// 1. A pair mismatch is decided before `agent-bootstrap` and before any change set,
//    so a refused run leaves no database, no secret value and no change set. The
//    test's observable is that `deployAgentChangeSet` was never called.
// 2. A change set that removes any resource, or replaces anything other than
//    the agent stack's own task definition, is deleted and refused, never
//    executed. The task-definition replacement is the normal image-bump shape.
const AGENT_COMMIT = 'b'.repeat(40);
const SERVICE_COMMIT = 'd'.repeat(40);
const API_COMMIT = 'c'.repeat(40);
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const TAG = `agent-artifacts-${AGENT_COMMIT}`;
const AGENT_STACK = 'AnyWearAgentRuntimeStack-beta';
const TARGET_GROUP_ARN = 'arn:aws:elasticloadbalancing:ap-east-1:650880818323:targetgroup/beta-anywear-agent/0123456789abcdef';
const SECRET_ARN = 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_database';
const API_BASE_URL = 'https://api.example.test';
// The four parameters a `deploy-agent` passes; the read-back in `fakeIo` echoes
// them, which is what the operation compares the deployed stack against.
const deployedParameters = () => [
  { ParameterKey: 'AgentImageDigest', ParameterValue: IMAGE_DIGEST },
  { ParameterKey: 'AgentCommitSha', ParameterValue: AGENT_COMMIT },
  { ParameterKey: 'AgentTargetGroupArn', ParameterValue: TARGET_GROUP_ARN },
  { ParameterKey: 'AgentDatabaseSecretArn', ParameterValue: SECRET_ARN },
];

const image = () => ({
  schema_version: 1,
  record_type: 'anywear_agent_image',
  repository: 'anywear-agent',
  repository_uri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/anywear-agent',
  tag: TAG,
  digest: IMAGE_DIGEST,
  service_contract: { api_commit: API_COMMIT, client_version: 27 },
  service_source: { service_commit: SERVICE_COMMIT },
});
// Issue #436: the deploy resolves the expected model environment from the one
// reviewed declaration and the run's own account/region.
const env = () => ({ GITHUB_RUN_ID: '77', INFRA_RETENTION_PROTECTION: 'true',
  AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1' });
const inputs = () => ({ agentArtifactTag: TAG, agentCommit: AGENT_COMMIT, serviceCommit: SERVICE_COMMIT });
const MODEL_SECRET_ARN = 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key';
const expectedModel = () => agentModelEnvironment(AGENT_MODEL_DECLARATION,
  { account: '650880818323', region: 'ap-east-1' });

// Issue #439: the two published Cognito identifiers and the stage-parameter paths
// CloudFormation resolves them from.
const COGNITO_VALUES = Object.freeze({
  COGNITO_USER_POOL_ID: 'ap-east-1_XqXt4Kw1L',
  COGNITO_CLIENT_ID: '4jp37atfitq59hmjo404342int',
});
const stageParameters = () => ({
  '/anywear/beta/api_base_url': API_BASE_URL,
  '/anywear/beta/cognito_user_pool_id': COGNITO_VALUES.COGNITO_USER_POOL_ID,
  '/anywear/beta/cognito_client_id': COGNITO_VALUES.COGNITO_CLIENT_ID,
});
const withoutParameter = (parameter) => {
  const map = stageParameters();
  delete map[parameter];
  return map;
};

// The deployed agent stack's task definition and task role, in the shape
// `cloudformation get-template` returns: the five model values as environment
// entries, the two Cognito identifiers as refs to defaulted SSM imports, and the
// two secretsmanager grants on the task role.
//
// Issue #436 rewind: `cdk.json` sets `@aws-cdk/aws-iam:minimizePolicies`, so the
// deployed template packs both grants into ONE statement holding both resources (and
// `@aws-cdk/core:enablePartitionLiterals` writes the model ARN as a literal). That
// `packed` shape is the default here because it is what the deployment submits; the
// `split` shape is the same two grants in two statements, which a synthesis without
// the flags produces.
const modelResource = () => `${MODEL_SECRET_ARN}-??????`;

const packedStatement = (overrides = {}) => ({
  Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
  Effect: 'Allow',
  Resource: [modelResource(), { Ref: 'AgentDatabaseSecretArn' }],
  ...overrides,
});

const splitStatements = () => [
  { Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
    Effect: 'Allow', Resource: { Ref: 'AgentDatabaseSecretArn' } },
  { Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
    Effect: 'Allow',
    Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' },
      ':secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key-??????']] } },
];

const deployedTemplate = ({ packing = 'packed' } = {}) => ({
  Parameters: {
    CognitoUserPoolIdParameter: { Type: 'AWS::SSM::Parameter::Value<String>',
      Default: '/anywear/beta/cognito_user_pool_id' },
    CognitoClientIdParameter: { Type: 'AWS::SSM::Parameter::Value<String>',
      Default: '/anywear/beta/cognito_client_id' },
  },
  Resources: {
    AgentTaskDefinition51789D54: {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        TaskRoleArn: { 'Fn::GetAtt': ['AgentTaskRoleAB8558E5', 'Arn'] },
        ContainerDefinitions: [{
          Name: 'AgentContainer',
          Environment: [
            { Name: 'COGNITO_USER_POOL_ID', Value: { Ref: 'CognitoUserPoolIdParameter' } },
            { Name: 'COGNITO_CLIENT_ID', Value: { Ref: 'CognitoClientIdParameter' } },
          ],
        }],
      },
    },
    AgentTaskRoleAB8558E5: {
      Type: 'AWS::IAM::Role',
      Properties: { RoleName: 'beta-anywear-agent-task' },
    },
    AgentTaskRoleDefaultPolicyD9D35507: {
      Type: 'AWS::IAM::Policy',
      Properties: {
        Roles: [{ Ref: 'AgentTaskRoleAB8558E5' }],
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: packing === 'packed' ? [packedStatement()] : splitStatements(),
        },
      },
    },
  },
});

// The seven entries the stack had before #436, the four AGENT_MODEL_* values,
// #500's AGENT_VISION_MODEL_ID and #439's two Cognito identifiers.
const taskEnvironment = () => [
  ['STAGE', 'beta'], ['NODE_ENV', 'production'], ['AWS_REGION', 'ap-east-1'],
  ['AGENT_COMMIT_SHA', AGENT_COMMIT], ['IMAGE_DIGEST', IMAGE_DIGEST],
  ['AGENT_DB_SECRET_ARN', SECRET_ARN], ['PORT', '3000'],
].map(([name, value]) => ({ name, value })).concat(
  Object.entries(expectedModel()).map(([name, value]) => ({ name, value })),
  Object.entries(COGNITO_VALUES).map(([name, value]) => ({ name, value })));

const deployedTaskDefinition = (overrides = {}) => ({
  containerDefinitions: [{ name: 'AgentContainer', environment: taskEnvironment(), ...overrides }],
});

function fakeIo({ changeSet, definition = deployedTaskDefinition(), template = deployedTemplate(),
  ssm = stageParameters() } = {}) {
  const calls = [];
  const io = {
    now: () => Date.parse('2026-12-08T00:00:00.000Z'),
    sleep: async () => {},
    // The operation evaluates `runAws: await io.runtimeAwsRunner()` before the bake.
    runtimeAwsRunner: async () => () => ({}),
    markChanged(stack) { calls.push(['changed', stack]); },
    async aws(args) {
      calls.push(['runtime-session', ...args.slice(0, 2)]);
      if (args[0] === 'sts') return { Account: '650880818323' };
      if (args[0] === 'ssm') {
        const name = args[args.indexOf('--name') + 1];
        calls.push(['ssm-read', name]);
        // Keyed by parameter name, so an absent or altered stage value is testable.
        return name in ssm ? { Parameter: { Value: ssm[name] } } : {};
      }
      if (args[0] === 'ecr') return { imageDetails: [{ imageDigest: IMAGE_DIGEST, imageTags: [TAG] }] };
      // Issue #436: the post-settle read-back reads the settled service's own task
      // definition under this existing runtime session.
      if (args[0] === 'ecs' && args[1] === 'describe-task-definition') {
        calls.push(['describe-task-definition', args[args.indexOf('--task-definition') + 1]]);
        return { taskDefinition: definition };
      }
      if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === 'AnyWearPlatformStack-beta') {
          return { Stacks: [{ StackName: name, StackStatus: 'UPDATE_COMPLETE',
            Outputs: [{ OutputKey: 'AgentDatabaseSecretArn', OutputValue: SECRET_ARN }] }] };
        }
        if (name === 'AnyWearEgressStack-beta') return { Stacks: [{ StackName: name, StackStatus: 'CREATE_COMPLETE' }] };
        if (name === 'AnyWearRuntimeStack-beta') {
          return { Stacks: [{ StackName: name, StackStatus: 'UPDATE_COMPLETE',
            Parameters: [{ ParameterKey: 'ServiceCommitSha', ParameterValue: SERVICE_COMMIT }],
            Outputs: [{ OutputKey: 'AgentTargetGroupArn', OutputValue: TARGET_GROUP_ARN }] }] };
        }
      }
      throw new Error(`unexpected runtime call ${args.slice(0, 2).join(' ')}`);
    },
    async awsAs(session, args) {
      assert.equal(session, 'deploy');
      calls.push(['deploy-session', ...args.slice(0, 2)]);
      if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
        const name = args[args.indexOf('--stack-name') + 1];
        assert.equal(name, AGENT_STACK);
        // The read-back: the agent stack is terminal and carries the four deployed
        // parameters the operation compares with its request.
        return { Stacks: [{ StackName: name, StackStatus: 'CREATE_COMPLETE',
          Parameters: deployedParameters() }] };
      }
      if (args[0] === 'cloudformation' && args[1] === 'get-template') {
        assert.equal(args[args.indexOf('--stack-name') + 1], AGENT_STACK);
        return { TemplateBody: JSON.stringify(template) };
      }
      if (args[1] === 'describe-change-set') return changeSet;
      if (args[1] === 'delete-change-set') { calls.push(['deleted-change-set']); return {}; }
      if (args[1] === 'execute-change-set') { calls.push(['executed-change-set']); return {}; }
      return {};
    },
    async oneShot(role, revision) { calls.push(['oneShot', role, revision.digest]); },
    async deployAgentChangeSet({ args }) { calls.push(['change-set', args.length]); },
  };
  return { io, calls };
}

const common = {
  loadAsset: async () => ({ asset: image() }),
  schemaGate: async () => ({}),
  serviceFloor: async () => 27,
};

test('a pair mismatch creates no change set and starts no task', async () => {
  for (const [label, github, floor, pattern] of [
    ['api_commit', async () => ({ type: 'submodule', sha: 'f'.repeat(40) }), 27, /pair check refused/],
    ['client_version', async () => ({ type: 'submodule', sha: API_COMMIT }), 28, /pair check refused/],
  ]) {
    const { io, calls } = fakeIo();
    await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(), github,
      serviceFloor: async () => floor }), pattern, label);
    assert.equal(calls.some((call) => call[0] === 'change-set'), false, `${label}: no create-change-set`);
    assert.equal(calls.some((call) => call[0] === 'oneShot'), false, `${label}: no one-shot`);
    assert.equal(calls.some((call) => call[0] === 'deleted-change-set'), false, label);
  }
});

test('a declared client_version of 0 is refused as below the live floor, never as absent', async () => {
  const { io, calls } = fakeIo();
  await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }),
    loadAsset: async () => ({ asset: { ...image(), service_contract: { api_commit: API_COMMIT, client_version: 0 } } }),
    serviceFloor: async () => 27 }), /pair check refused/);
  assert.equal(calls.some((call) => call[0] === 'change-set'), false, 'no create-change-set');
  assert.equal(calls.some((call) => call[0] === 'oneShot'), false, 'no one-shot');
});

test('a replacement or a remove in the change set is deleted and refused', async () => {
  for (const [label, row] of [
    ['replacement', { Type: 'Modify', ResourceChange: { LogicalResourceId: 'AgentService', ResourceType: 'AWS::ECS::Service', Action: 'Modify', Replacement: 'True' } }],
    ['remove', { Type: 'Remove', ResourceChange: { LogicalResourceId: 'AgentLogGroup', ResourceType: 'AWS::Logs::LogGroup', Action: 'Remove' } }],
  ]) {
    const { io, calls } = fakeIo({ changeSet: { Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [row] } });
    await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(),
      github: async () => ({ type: 'submodule', sha: API_COMMIT }) }),
    /deploy-agent refuses the agent change set .*would be replaced or removed/, label);
    assert.equal(calls.some((call) => call[0] === 'deleted-change-set'), true, `${label}: the set is deleted`);
    assert.equal(calls.some((call) => call[0] === 'executed-change-set'), false, `${label}: nothing executes`);
  }
});

// Issue #415 run 48064906839: an image bump replaces `AWS::ECS::TaskDefinition`
// on every deploy, so the guard must allow that one replacement or every agent
// update after the first (including the rollback's redeploy) is refused. Every
// other replacement and every removal stays refused.
test('the agent change-set guard allows only the task-definition replacement', async () => {
  const classification = (resourceChanges) => ({ converged: false, resource_changes: resourceChanges });
  const row = (overrides = {}) => ({
    action_type: 'Modify', logical_id: 'AgentTaskDefinition51789D54',
    resource_type: 'AWS::ECS::TaskDefinition', replacement: 'False', ...overrides,
  });
  const surface = () => {
    const calls = [];
    return { calls, io: { async awsAs() { calls.push('deleted-change-set'); } } };
  };

  // The exact shape the failing run printed: the service and an alarm are plain
  // Modifies; only the task definition says Replacement: True.
  const accepted = surface();
  const result = await judgeAgentChangeSet(accepted.io, classification([
    row({ logical_id: 'AgentRunningNotDesiredAlarm1130B045', resource_type: 'AWS::CloudWatch::Alarm' }),
    row({ logical_id: 'AgentService17391595', resource_type: 'AWS::ECS::Service' }),
    row({ replacement: 'True' }),
  ]), 'anywear-agent-48064906839');
  assert.equal(result.converged, false);
  assert.deepEqual(accepted.calls, [], 'the accepted set is not deleted');

  // Every other replacement or removal is still refused, and the set is deleted.
  for (const [label, resourceChange] of [
    ['service replacement', row({ logical_id: 'AgentService17391595', resource_type: 'AWS::ECS::Service', replacement: 'True' })],
    ['alarm replacement', row({ logical_id: 'AgentRunningNotDesiredAlarm1130B045', resource_type: 'AWS::CloudWatch::Alarm', replacement: 'True' })],
    ['log group replacement', row({ logical_id: 'AgentLogGroup', resource_type: 'AWS::Logs::LogGroup', replacement: 'Conditional' })],
    ['task definition removed', row({ action_type: 'Remove', replacement: undefined })],
    ['task definition conditional replacement', row({ replacement: 'Conditional' })],
    ['other resource replacement', row({ logical_id: 'AgentTargetGroup', resource_type: 'AWS::ElasticLoadBalancingV2::TargetGroup', replacement: 'True' })],
  ]) {
    const refused = surface();
    await assert.rejects(judgeAgentChangeSet(refused.io, classification([resourceChange]),
      'anywear-agent-48064906839'), /would be replaced or removed/, label);
    assert.deepEqual(refused.calls, ['deleted-change-set'], `${label}: the set is deleted`);
  }
});

test('the change-set arguments are exactly the four reviewed parameters', () => {
  const parameters = { AgentImageDigest: IMAGE_DIGEST, AgentCommitSha: AGENT_COMMIT,
    AgentTargetGroupArn: TARGET_GROUP_ARN, AgentDatabaseSecretArn: SECRET_ARN };
  const args = agentCdkDeployArguments({ parameters, changeSetName: 'anywear-agent-77', retentionProtection: 'true' });
  assert.deepEqual(Object.keys(parameters).sort(), [...AGENT_DEPLOY_PARAMETER_KEYS].sort());
  assert.ok(args.includes('deployScope=agent'));
  assert.ok(args.includes('--previous-parameters=false'));
  assert.equal(args.filter((arg) => arg === '--parameters').length, 4);
  for (const key of AGENT_DEPLOY_PARAMETER_KEYS) {
    assert.ok(args.includes(`${AGENT_STACK}:${key}=${parameters[key]}`), key);
  }
  assert.throws(() => agentCdkDeployArguments({ parameters: { ...parameters, Extra: 'x' },
    changeSetName: 'anywear-agent-77', retentionProtection: 'true' }), /exactly the four reviewed parameters/);
  assert.throws(() => agentCdkDeployArguments({ parameters,
    changeSetName: 'bad name', retentionProtection: 'true' }), /Invalid agent change-set name/);
});

test('the agent one-shot task definitions carry an ARN and no connection string', async () => {
  const script = await readFile(new URL('../../.github/scripts/run-one-shot-task.sh', import.meta.url), 'utf8');
  // The three agent roles exist, each reads its Platform-owned task role output, and
  // each's entry point is derived from the role (the probe appends the read-only
  // action).
  for (const [role, taskRoleOutput] of [['agent-bootstrap', 'AgentBootstrapTaskRoleArn'],
    ['agent-verify', 'AgentVerifyTaskRoleArn'], ['agent-migrate', 'AgentMigrateTaskRoleArn']]) {
    assert.match(script, new RegExp(role), role);
    assert.match(script, new RegExp(taskRoleOutput), role);
  }
  assert.ok(script.includes('command="dist/${role}.js"'), 'the agent entry point is the role script');
  // Issue #415: the deploy gate's probe registers only the read-only
  // `schema-journal` action and takes no payload or cursor argument.
  assert.match(script, /if \$role == "agent-verify" then \[\$action\] else \[\] end/);
  assert.match(script, /if \[\[ "\$role" == "agent-verify" \]\]; then\n\s*\[\[ "\$verify_api_url" == "schema-journal" \]\]/);
  assert.doesNotMatch(script, /run-evidence|run-children|\$run_cursor/);
  assert.match(script, /aws ecs deregister-task-definition --task-definition "\$task_definition_arn"/);
  // The agent environment branch is exactly the documented values; the Service
  // branch keeps the DSN inputs. A host, port, database name or assembled URL in the
  // agent branch would fail here.
  const start = script.indexOf('if ($role | startswith("agent-")) then');
  const end = script.indexOf('NODE_ENV', start);
  assert.ok(start > 0 && end > start, 'the agent environment branch precedes the Service branch');
  const agentBranch = script.slice(start, end);
  for (const name of ['STAGE', 'AWS_REGION', 'AGENT_COMMIT_SHA', 'AGENT_DB_SECRET_ARN']) {
    assert.ok(agentBranch.includes(`{name:"${name}"`), name);
  }
  assert.ok(agentBranch.includes('MASTER_SECRET_ARN'));
  for (const forbidden of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_SECRET_ARN', 'postgres://']) {
    assert.equal(agentBranch.includes(`{name:"${forbidden}`), false,
      `${forbidden} must not reach an agent task definition`);
  }
});

// --------------------------------------------------------------------------
// Issue #437: the success gate line names the probed path, and the settle-time
// identity proof stays where it is.

// The printed run line is the only record (#207), so capture stdout for one call
// and assert what an operator reads — the pattern `restore-release.test.mjs` uses.
async function captureStdout(run) {
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try { return { value: await run(), lines }; }
  finally { process.stdout.write = original; }
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One passing `deployAgent`: the three settle/health/bake observables are injected,
// so the test asserts the printed shapes and the order of the two proofs.
const passingBake = () => ({
  name: 'beta-anywear-agent-bake', result: 'passed',
  started_at: '2026-12-08T00:00:00.000Z', ended_at: '2026-12-08T00:05:00.000Z',
  duration_seconds: 300, agent_commit: AGENT_COMMIT, image_digest: IMAGE_DIGEST,
  target_group: 'targetgroup/beta-anywear-agent/0123456789abcdef',
  probe: { interval_seconds: 15, probes_sent: 20, request_floor: 15, path: '/chat/readyz' },
  signals: [],
});
const settledService = () => ({
  service: { service_name: 'beta-anywear-agent',
    task_definition: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:3',
    primary_deployment_id: 'ecs-svc/1' },
  settle: { window_seconds: 600, poll_seconds: 15, reads: 1,
    first_read_at: '2026-12-08T00:00:00.000Z', settled_at: '2026-12-08T00:00:00.000Z', waited_seconds: 0 },
  baselineDeploymentIds: ['ecs-svc/1'],
});
const chatHealthBody = () => ({ status: 'ok', agent_commit: AGENT_COMMIT, agent_image_digest: IMAGE_DIGEST,
  service_contract: { api_commit: API_COMMIT, client_version: 27 }, minimum_client_version: 27,
  chat_protocol: 'durable-checkpoint-v1', schema_version: 9 });

test('a passing deploy prints probe_path on the bake gate line after the health line', async () => {
  const { io } = fakeIo();
  const order = [];
  let settleCalls = 0;
  const settleSpy = async () => { settleCalls += 1; return settledService(); };
  const chatHealthSpy = async () => { order.push('chatHealth'); return chatHealthBody(); };
  const bakeSpy = async (options) => {
    order.push('bake');
    // The operation hands the bake the deploy's own clock, endpoint and identity.
    assert.equal(options.apiBaseUrl, API_BASE_URL);
    assert.equal(options.stage, 'beta');
    assert.deepEqual(options.baselineDeploymentIds, ['ecs-svc/1']);
    assert.equal(typeof options.runAws, 'function');
    return passingBake();
  };
  const { lines } = await captureStdout(() => deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }),
    settle: settleSpy, chatHealth: chatHealthSpy, bake: bakeSpy }));
  assert.equal(settleCalls, 1, 'the settle proof ran once');
  assert.deepEqual(order, ['chatHealth', 'bake']);

  const bakeLine = lines.find((line) => line.includes('"gate":"beta-anywear-agent-bake"'));
  const healthLine = lines.find((line) => line.includes('"gate":"beta-anywear-agent-chat-health"'));
  assert.ok(healthLine, 'the chat-health identity line is printed');
  assert.ok(bakeLine, 'the bake gate line is printed');
  assert.ok(bakeLine.includes('"probe_path":"/chat/readyz"'), bakeLine);
  assert.ok(lines.indexOf(healthLine) < lines.indexOf(bakeLine),
    'the identity proof precedes the bake gate line');

  // Every pre-change field of the success line stays, pinned to the request.
  assert.deepEqual(JSON.parse(bakeLine), {
    gate: 'beta-anywear-agent-bake',
    result: 'passed',
    duration_seconds: 300,
    probe_path: '/chat/readyz',
    probes_sent: 20,
    agent_commit: AGENT_COMMIT,
    agent_image_digest: IMAGE_DIGEST,
    service_commit: SERVICE_COMMIT,
    minimum_client_version: 27,
    template_parameters: {
      AgentImageDigest: IMAGE_DIGEST,
      AgentCommitSha: AGENT_COMMIT,
      AgentTargetGroupArn: TARGET_GROUP_ARN,
      AgentDatabaseSecretArn: SECRET_ARN,
    },
  });
  assert.deepEqual(JSON.parse(healthLine).service_contract, { api_commit: API_COMMIT, client_version: 27 });
});

test('the settle-time identity proof reads /chat/health and names each mismatched field', async () => {
  const expected = { agentCommit: AGENT_COMMIT, imageDigest: IMAGE_DIGEST, apiCommit: API_COMMIT };
  const requested = [];
  const healthy = await readChatHealth(API_BASE_URL, expected, { timeoutMs: 1,
    fetchImpl: async (url, options) => {
      requested.push([url, options]);
      return { ok: true, status: 200, json: async () => chatHealthBody() };
    } });
  assert.equal(healthy.agent_commit, AGENT_COMMIT);
  assert.equal(requested.length, 1);
  assert.equal(requested[0][0], `${API_BASE_URL}/chat/health`, 'the identity proof reads the health route');

  for (const [field, altered] of [
    ['agent_commit', { ...chatHealthBody(), agent_commit: 'e'.repeat(40) }],
    ['agent_image_digest', { ...chatHealthBody(), agent_image_digest: `sha256:${'f'.repeat(64)}` }],
    ['service_contract.api_commit', { ...chatHealthBody(),
      service_contract: { api_commit: 'e'.repeat(40), client_version: 27 } }],
  ]) {
    await assert.rejects(readChatHealth(API_BASE_URL, expected, { timeoutMs: 1,
      fetchImpl: async (url) => {
        assert.equal(url, `${API_BASE_URL}/chat/health`);
        return { ok: true, status: 200, json: async () => altered };
      } }), new RegExp(`/chat/health identity differs: ${escapeRegExp(field)} `), field);
  }
  // Issue #559: `/chat/health.minimum_client_version` is the Service global floor
  // (27), equal to the sealed service_contract.client_version. Health is NOT the
  // chat-floor channel. Old responses (Service floor 26, durable-messages
  // protocol, schema 7) refuse immediately, never polled as unavailability.
  const { chat_protocol: _noProtocol, ...healthWithoutProtocol } = chatHealthBody();
  const { schema_version: _noSchema, ...healthWithoutSchema } = chatHealthBody();
  for (const [label, altered, pattern] of [
    ['old Service floor', { ...chatHealthBody(), minimum_client_version: 26,
      service_contract: { api_commit: API_COMMIT, client_version: 26 } },
      /Service global compiled floor 26 is refused: the checkpoint-memory candidate requires 27/],
    ['health claiming 28 over a sealed Service floor 27', { ...chatHealthBody(), minimum_client_version: 28 },
      /health reports the Service global floor, not the Agent chat floor 28/],
    ['missing chat protocol', healthWithoutProtocol, /chat_protocol undefined is not durable-checkpoint-v1/],
    ['old chat protocol', { ...chatHealthBody(), chat_protocol: 'durable-messages-v1' }, /not durable-checkpoint-v1/],
    ['missing Agent schema', healthWithoutSchema, /Invalid Agent schema version|requires schema 9/],
    ['old schema 8 Agent health', { ...chatHealthBody(), schema_version: 8 }, /requires schema 9/],
    ['old v7 Agent health', { ...chatHealthBody(), schema_version: 7 }, /requires schema 9/],
  ]) {
    await assert.rejects(readChatHealth(API_BASE_URL, expected, { timeoutMs: 1,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => altered }) }), pattern, label);
  }

  // A schema-9 vs old schema-8 mismatch is a definitive contract refusal, not
  // a transient unavailability: it fails fast on the first response without
  // sleeping/retrying for the whole health timeout window.
  const retry = { fetches: 0, sleeps: 0 };
  await assert.rejects(readChatHealth(API_BASE_URL, expected, { timeoutMs: 600_000,
    sleep: async () => { retry.sleeps += 1; },
    fetchImpl: async () => {
      retry.fetches += 1;
      return { ok: true, status: 200, json: async () => ({ ...chatHealthBody(), schema_version: 8 }) };
    } }), /requires schema 9/);
  assert.equal(retry.fetches, 1, 'the old schema-8 health response is not retried');
  assert.equal(retry.sleeps, 0, 'no retry sleep on a definitive schema mismatch');
});

test('a live Service on the pre-#559 global floor 26 refuses deploy-agent before any mutation', async () => {
  const { io, calls } = fakeIo();
  await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }), serviceFloor: async () => 26 }),
  /Service global compiled floor 26 is refused: the checkpoint-memory candidate requires 27/);
  assert.equal(calls.some((call) => call[0] === 'oneShot'), false, 'no bootstrap, probe or migration runs');
  assert.equal(calls.some((call) => call[0] === 'change-set'), false, 'no change set is created');
});

test('deploy-agent refuses an automatic Agent schema 8→9 migration until the authorized drain cutover gate has run', async () => {
  const boundary = {
    result: 'compatible',
    asset: { sha256: 'e'.repeat(64), current_version: 9, minimum_version: 9,
      minimum_migration_count: 9, journal_length: 9 },
    applied: { schema_version: 8, journal_length: 8, journal_table_present: true },
    comparison: { checked_entries: 8, prefix_sha256: 'f'.repeat(64), pending_migrations: 1 },
    reader: {},
  };
  const { io, calls } = fakeIo();
  await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }),
    schemaGate: async () => boundary }),
  /deploy-agent refuses the Agent schema 8→9 migration automatically: old schema-8 writers must be drained and the separately authorized cutover-agent-schema9 candidate gate \(zero pending\/running reply attempts \+ quiescence\) must approve the migration first; no change set was created/);
  assert.equal(calls.some((call) => call[0] === 'oneShot' && call[1] === 'agent-migrate'), false,
    'the schema 8→9 migration one-shot does not run');
  assert.equal(calls.some((call) => call[0] === 'change-set'), false, 'no change set is created');

  // A fresh database (no applied rows) and an already schema-9 database are not
  // blocked: ordinary deploy-agent may create schema 9 from empty or proceed
  // after the authorized drain cutover has already applied it.
  for (const applied of [{ schema_version: null, journal_length: 0, journal_table_present: false },
    { schema_version: 9, journal_length: 9, journal_table_present: true }]) {
    const next = fakeIo();
    await captureStdout(() => deployAgent({ ...common, io: next.io, env: env(), inputs: inputs(),
      github: async () => ({ type: 'submodule', sha: API_COMMIT }),
      schemaGate: async () => ({
        ...boundary, applied,
        comparison: { ...boundary.comparison, pending_migrations: applied.journal_length === 9 ? 0 : 9 },
      }),
      settle: async () => settledService(), chatHealth: async () => chatHealthBody(),
      bake: async () => passingBake() }));
    assert.equal(next.calls.some((call) => call[0] === 'oneShot' && call[1] === 'agent-migrate'), true,
      `applied schema ${String(applied.schema_version)} is allowed`);
  }
});

// --------------------------------------------------------------------------
// Issue #436: the model configuration read-back. After the settle, the operation
// reads the settled service's own registered task definition under the existing
// runtime session, proves it against the reviewed declaration, proves the deployed
// template's task role carries the one model read, and prints one proof line.
// No Secrets Manager call is made.

test('the model-configuration read-back runs after settle on the settled task definition', async () => {
  const { io, calls } = fakeIo();
  const settled = settledService();
  const settleSpy = async () => { calls.push(['settle']); return settled; };
  const { lines } = await captureStdout(() => deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }),
    settle: settleSpy, chatHealth: async () => chatHealthBody(), bake: async () => passingBake() }));

  const settleIndex = calls.findIndex((call) => call[0] === 'settle');
  const read = calls.find((call) => call[0] === 'describe-task-definition');
  assert.ok(settleIndex >= 0, 'the settle ran');
  assert.ok(read, 'the registered task definition is read back');
  assert.equal(read[1], settled.service.task_definition,
    'the read-back names the settled service task definition');
  assert.ok(calls.indexOf(read) > settleIndex, 'the read-back runs after the settle');
  // The proof is a read of the existing runtime session, never a Secrets Manager call.
  assert.equal(calls.some((call) => call[0] === 'secretsmanager'), false, 'no Secrets Manager call');

  const line = lines.find((entry) => entry.includes('"gate":"beta-anywear-agent-model-configuration"'));
  assert.ok(line, 'the model-configuration proof line is printed');
  assert.deepEqual(JSON.parse(line), {
    gate: 'beta-anywear-agent-model-configuration',
    result: 'proven',
    task_definition: settled.service.task_definition,
    environment: ['AGENT_MODEL_PROVIDER', 'AGENT_MODEL_ID', 'AGENT_MODEL_BASE_URL', 'AGENT_MODEL_API_KEY_SECRET_ARN',
      'AGENT_VISION_MODEL_ID'],
    provider: 'deepseek',
    model_id: 'deepseek-flash',
    vision_model_id: 'deepseek-flash',
    base_url: 'https://api.deepseek.com',
    secret_arn: MODEL_SECRET_ARN,
    // The acceptance number and the observed packing, both on the line: two grants
    // in one statement is the deployed `minimizePolicies` shape, not a shortfall.
    task_role_secret_grants: 2,
    task_role_secret_statements: 1,
  });
  // The post-settle identity proof and the bake still follow it.
  const identity = lines.find((entry) => entry.includes('"gate":"beta-anywear-agent-ecs-identity"'));
  assert.ok(identity && lines.indexOf(line) < lines.indexOf(identity),
    'the model-configuration line precedes the identity proof');
});

test('a settled task definition without the model values refuses the run before health', async () => {
  const environment = taskEnvironment().filter((entry) => !entry.name.startsWith('AGENT_MODEL_'));
  const { io } = fakeIo({ definition: deployedTaskDefinition({ environment }) });
  let health = 0;
  await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }),
    settle: async () => settledService(),
    chatHealth: async () => { health += 1; return chatHealthBody(); },
    bake: async () => passingBake() }), /does not carry AGENT_MODEL_PROVIDER/);
  assert.equal(health, 0, 'no health probe after a refused model read-back');
});

test('assertAgentModelTaskDefinition accepts only the five reviewed entries and no secrets', () => {
  const expected = expectedModel();
  assert.deepEqual(assertAgentModelTaskDefinition(deployedTaskDefinition(), expected), expected);

  const refuse = (definition, pattern) =>
    assert.throws(() => assertAgentModelTaskDefinition(definition, expected), pattern);
  // Missing values: the old seven-entry environment, and one removed value.
  refuse({ containerDefinitions: [{ name: 'AgentContainer',
    environment: taskEnvironment().filter((entry) => !entry.name.startsWith('AGENT_MODEL_')
      && entry.name !== 'AGENT_VISION_MODEL_ID') }] },
  /does not carry AGENT_MODEL_PROVIDER/);
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .filter((entry) => entry.name !== 'AGENT_MODEL_BASE_URL') }), /does not carry AGENT_MODEL_BASE_URL/);
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .filter((entry) => entry.name !== 'AGENT_VISION_MODEL_ID') }),
  /does not carry AGENT_VISION_MODEL_ID/);
  // A wrong value is refused naming both sides. `deepseek-v4-pro` is the retired
  // Agent chat model, so the read-back refuses it for both reviewed ids.
  refuse(deployedTaskDefinition({ environment: taskEnvironment().map((entry) =>
    entry.name === 'AGENT_MODEL_ID' ? { ...entry, value: 'deepseek-v4-pro' } : entry) }),
  /carries AGENT_MODEL_ID deepseek-v4-pro, not the reviewed deepseek-flash/);
  refuse(deployedTaskDefinition({ environment: taskEnvironment().map((entry) =>
    entry.name === 'AGENT_VISION_MODEL_ID' ? { ...entry, value: 'deepseek-v4-pro' } : entry) }),
  /carries AGENT_VISION_MODEL_ID deepseek-v4-pro, not the reviewed deepseek-flash/);
  // Duplicated and unreviewed model names.
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .concat([{ name: 'AGENT_MODEL_ID', value: expected.AGENT_MODEL_ID }]) }), /duplicate name/);
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .concat([{ name: 'AGENT_MODEL_TEMPERATURE', value: '0.2' }]) }),
  /unreviewed model environment name AGENT_MODEL_TEMPERATURE/);
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .concat([{ name: 'AGENT_VISION_MODEL_VERSION', value: '2026-12-15' }]) }),
  /unreviewed model environment name AGENT_VISION_MODEL_VERSION/);
  // A `secrets:` injection would put a value in the task definition.
  refuse(deployedTaskDefinition({ secrets: [{ name: 'AGENT_MODEL_API_KEY', valueFrom: MODEL_SECRET_ARN }] }),
    /must not inject container secrets/);
  // Shape refusals.
  refuse(undefined, /task definition is unavailable/);
  refuse({ containerDefinitions: [{ name: 'One' }, { name: 'Two' }] }, /exactly one container/);
  refuse({ containerDefinitions: [{ name: 'AgentContainer' }] }, /environment is unavailable/);
});

test('assertAgentModelPolicy proves two grants in either packing and no KMS or VLM statement', () => {
  const expected = expectedModel();
  // The deployed packing: both grants in one statement holding both resources.
  assert.deepEqual(assertAgentModelPolicy(deployedTemplate(), expected), {
    grants: 2, statements: 1, resource: modelResource(),
  });
  // The same two grants in two statements, the shape a synthesis without
  // `minimizePolicies` produces. The proof judges grants, so both pass.
  assert.deepEqual(assertAgentModelPolicy(deployedTemplate({ packing: 'split' }), expected), {
    grants: 2, statements: 2, resource: modelResource(),
  });
  // A resolved template may carry the DSN parameter's value instead of its `Ref`.
  const resolvedDsn = deployedTemplate();
  resolvedDsn.Resources.AgentTaskRoleDefaultPolicyD9D35507.Properties.PolicyDocument.Statement = [
    packedStatement({ Resource: [modelResource(),
      'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_database-AB12CD'] }),
  ];
  assert.deepEqual(assertAgentModelPolicy(resolvedDsn, expected), {
    grants: 2, statements: 1, resource: modelResource(),
  });

  const withStatements = (statements) => {
    const template = deployedTemplate();
    template.Resources.AgentTaskRoleDefaultPolicyD9D35507.Properties.PolicyDocument.Statement = statements;
    return template;
  };
  const dsnStatement = () => ({
    Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
    Effect: 'Allow', Resource: { Ref: 'AgentDatabaseSecretArn' },
  });
  // The pre-#436 surface: the DSN grant alone.
  assert.throws(() => assertAgentModelPolicy(withStatements([dsnStatement()]), expected),
    /exactly one secretsmanager grant on .*agent_model_api_key-\?\?\?\?\?\?/);
  // A different secret name is not the reviewed reference.
  assert.throws(() => assertAgentModelPolicy(withStatements([dsnStatement(), packedStatement({
    Resource: ['arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/other_model_key-??????',
      { Ref: 'AgentDatabaseSecretArn' }],
  })]), expected), /exactly one secretsmanager grant on/);
  // The model grant's actions are exactly the two reviewed ones.
  assert.throws(() => assertAgentModelPolicy(withStatements([dsnStatement(),
    packedStatement({ Action: ['secretsmanager:GetSecretValue'], Resource: [modelResource()] })]), expected),
  /must carry exactly secretsmanager:DescribeSecret and secretsmanager:GetSecretValue/);
  // A third secretsmanager resource is refused in either packing.
  assert.throws(() => assertAgentModelPolicy(withStatements([packedStatement({
    Resource: [modelResource(), { Ref: 'AgentDatabaseSecretArn' },
      'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/unreviewed-??????'],
  })]), expected), /must carry no third secretsmanager resource/);
  assert.throws(() => assertAgentModelPolicy(withStatements([dsnStatement(), packedStatement({
    Resource: [modelResource()] }),
  { Action: ['secretsmanager:GetSecretValue'], Effect: 'Allow',
    Resource: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/unreviewed-??????' }]), expected),
  /must carry no third secretsmanager resource/);
  // A KMS statement would mean a customer-managed key the name-only import cannot use.
  assert.throws(() => assertAgentModelPolicy(withStatements([dsnStatement(), packedStatement({
    Resource: [modelResource()] }),
  { Action: ['kms:Decrypt'], Effect: 'Allow', Resource: '*' }]), expected), /must carry no KMS action/);
  // The stage VLM credential is a different model credential.
  assert.throws(() => assertAgentModelPolicy(withStatements([dsnStatement(), packedStatement({
    Resource: [modelResource()] }),
  { Action: ['ssm:GetParameter'], Effect: 'Allow',
    Resource: 'arn:aws:ssm:ap-east-1:650880818323:parameter/anywear/beta/vlm_config_arn' }]), expected),
  /must not name the stage VLM credential/);
  // A template that does not name the task role cannot prove the grant.
  assert.throws(() => assertAgentModelPolicy({ Resources: {} }, expected), /exactly one task definition/);
});

// --------------------------------------------------------------------------
// Issue #439: the Cognito configuration. The two stage identifiers are read before
// the first mutation, so a stage that cannot publish them is refused while Beta is
// unchanged, and the settled task definition plus the deployed template prove both
// entries after the settle. Identifiers are not credentials: no Secrets Manager
// call and no container `secrets`.

test('the Cognito read refuses an absent, empty, whitespace-padded or malformed parameter before any mutation', async () => {
  const cases = [
    ['absent pool id', withoutParameter('/anywear/beta/cognito_user_pool_id'),
      /cognito_user_pool_id; it is absent or empty/],
    ['empty pool id', { ...stageParameters(), '/anywear/beta/cognito_user_pool_id': '' },
      /cognito_user_pool_id; it is absent or empty/],
    ['whitespace-padded pool id', { ...stageParameters(),
      '/anywear/beta/cognito_user_pool_id': ` ${COGNITO_VALUES.COGNITO_USER_POOL_ID}` },
    /cognito_user_pool_id without surrounding whitespace/],
    ['trailing-whitespace pool id', { ...stageParameters(),
      '/anywear/beta/cognito_user_pool_id': `${COGNITO_VALUES.COGNITO_USER_POOL_ID}\n` },
    /cognito_user_pool_id without surrounding whitespace/],
    ['malformed pool id', { ...stageParameters(), '/anywear/beta/cognito_user_pool_id': 'not-a-pool' },
      /Cognito user pool id of the form <region>_<id> at \/anywear\/beta\/cognito_user_pool_id/],
    ['absent client id', withoutParameter('/anywear/beta/cognito_client_id'),
      /cognito_client_id; it is absent or empty/],
    ['empty client id', { ...stageParameters(), '/anywear/beta/cognito_client_id': '' },
      /cognito_client_id; it is absent or empty/],
    ['whitespace-padded client id', { ...stageParameters(),
      '/anywear/beta/cognito_client_id': ` ${COGNITO_VALUES.COGNITO_CLIENT_ID} ` },
    /cognito_client_id without surrounding whitespace/],
  ];
  for (const [label, ssm, pattern] of cases) {
    const { io, calls } = fakeIo({ ssm });
    let schemaGateCalls = 0;
    await assert.rejects(deployAgent({ ...common, io, env: env(), inputs: inputs(),
      github: async () => ({ type: 'submodule', sha: API_COMMIT }),
      schemaGate: async () => { schemaGateCalls += 1; return {}; } }), pattern, label);
    // The refusal precedes every mutation: no one-shot task of any family
    // (bootstrap, schema-journal probe, migrate), no change set and no read-back.
    assert.equal(calls.some((call) => call[0] === 'oneShot'), false, `${label}: no one-shot task`);
    assert.equal(schemaGateCalls, 0, `${label}: no schema-journal probe`);
    assert.equal(calls.some((call) => call[0] === 'change-set'), false, `${label}: no create-change-set`);
    assert.equal(calls.some((call) => call[0] === 'deleted-change-set'
      || call[0] === 'executed-change-set'), false, label);
    assert.equal(calls.some((call) => call[0] === 'describe-task-definition'), false, label);
    assert.equal(calls.some((call) => call[0] === 'secretsmanager'), false, label);
  }
});

test('a passing deploy reads both identifiers before the mutations and prints the Cognito proof first', async () => {
  const { io, calls } = fakeIo();
  const floorSpy = async () => { calls.push(['serviceFloor']); return 27; };
  const { lines } = await captureStdout(() => deployAgent({ ...common, io, env: env(), inputs: inputs(),
    github: async () => ({ type: 'submodule', sha: API_COMMIT }),
    serviceFloor: floorSpy,
    settle: async () => { calls.push(['settle']); return settledService(); },
    chatHealth: async () => chatHealthBody(), bake: async () => passingBake() }));

  const index = (predicate) => calls.findIndex(predicate);
  const poolRead = index((call) => call[0] === 'ssm-read' && call[1] === '/anywear/beta/cognito_user_pool_id');
  const clientRead = index((call) => call[0] === 'ssm-read' && call[1] === '/anywear/beta/cognito_client_id');
  const floor = index((call) => call[0] === 'serviceFloor');
  const firstMutation = index((call) => call[0] === 'oneShot');
  const changeSet = index((call) => call[0] === 'change-set');
  const settle = index((call) => call[0] === 'settle');
  const readBack = index((call) => call[0] === 'describe-task-definition');
  assert.ok(poolRead >= 0 && clientRead >= 0, 'both published identifiers are read');
  // Immediately after the api_base_url read: before the live floor, the pair rules,
  // agent-bootstrap, the schema probe, agent-migrate and the change set.
  assert.ok(poolRead < floor && clientRead < floor, 'both reads precede the /health floor');
  assert.ok(clientRead < firstMutation && clientRead < changeSet, 'both reads precede the first mutation');
  assert.ok(readBack > settle, 'the read-back runs after the settle');
  assert.equal(calls.some((call) => call[0] === 'secretsmanager'), false, 'no Secrets Manager call');

  const cognitoLine = lines.find((entry) => entry.includes('"gate":"beta-anywear-agent-cognito-configuration"'));
  const modelLine = lines.find((entry) => entry.includes('"gate":"beta-anywear-agent-model-configuration"'));
  assert.ok(cognitoLine, 'the Cognito proof line is printed');
  assert.deepEqual(JSON.parse(cognitoLine), {
    gate: 'beta-anywear-agent-cognito-configuration',
    result: 'proven',
    task_definition: settledService().service.task_definition,
    environment: [...AGENT_COGNITO_ENVIRONMENT_NAMES],
    user_pool_id: COGNITO_VALUES.COGNITO_USER_POOL_ID,
    client_id: COGNITO_VALUES.COGNITO_CLIENT_ID,
    parameters: Object.fromEntries(AGENT_COGNITO_PARAMETERS.map((row) => [row.name, row.parameter])),
    container_secrets: 0,
  });
  assert.ok(modelLine, 'the model proof line still prints');
  assert.ok(lines.indexOf(cognitoLine) < lines.indexOf(modelLine),
    'the Cognito line precedes the model line');
});

test('assertAgentCognitoTaskDefinition accepts only the two published identifiers and no secrets', () => {
  assert.deepEqual(assertAgentCognitoTaskDefinition(deployedTaskDefinition(), COGNITO_VALUES),
    COGNITO_VALUES);
  const refuse = (definition, pattern) =>
    assert.throws(() => assertAgentCognitoTaskDefinition(definition, COGNITO_VALUES), pattern);

  // A missing name is the configuration the running task refuses chat over.
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .filter((entry) => entry.name !== 'COGNITO_USER_POOL_ID') }),
  /does not carry COGNITO_USER_POOL_ID; the Cognito configuration is incomplete/);
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .filter((entry) => entry.name !== 'COGNITO_CLIENT_ID') }),
  /does not carry COGNITO_CLIENT_ID; the Cognito configuration is incomplete/);
  // A wrong value is refused naming both sides.
  refuse(deployedTaskDefinition({ environment: taskEnvironment().map((entry) =>
    (entry.name === 'COGNITO_CLIENT_ID' ? { ...entry, value: 'another-client-id' } : entry)) }),
  /carries COGNITO_CLIENT_ID another-client-id, not the published 4jp37atfitq59hmjo404342int/);
  // A duplicate name could shadow the published entry at registration.
  refuse(deployedTaskDefinition({ environment: taskEnvironment()
    .concat([{ name: 'COGNITO_CLIENT_ID', value: COGNITO_VALUES.COGNITO_CLIENT_ID }]) }),
  /declares a duplicate name/);
  // Identifiers are not credentials, so a `secrets:` injection is refused.
  refuse(deployedTaskDefinition({ secrets: [{ name: 'COGNITO_CLIENT_ID', valueFrom: SECRET_ARN }] }),
    /must not inject container secrets/);
  // Shape refusals.
  refuse(undefined, /task definition is unavailable/);
  refuse({ containerDefinitions: [{ name: 'One' }, { name: 'Two' }] }, /exactly one container/);
  refuse({ containerDefinitions: [{ name: 'AgentContainer' }] }, /environment is unavailable/);
});

test('assertAgentCognitoTemplate accepts only the two defaulted SSM references and no secrets', () => {
  const expectedPaths = {
    COGNITO_USER_POOL_ID: '/anywear/beta/cognito_user_pool_id',
    COGNITO_CLIENT_ID: '/anywear/beta/cognito_client_id',
  };
  assert.deepEqual(assertAgentCognitoTemplate(deployedTemplate()), expectedPaths);

  const containerOf = (template) => template.Resources.AgentTaskDefinition51789D54
    .Properties.ContainerDefinitions[0];
  const withEnvironment = (overrides) => {
    const template = deployedTemplate();
    for (const [name, value] of Object.entries(overrides)) {
      containerOf(template).Environment.find((entry) => entry.Name === name).Value = value;
    }
    return template;
  };

  // A literal value would paste a stage identifier into the template.
  assert.throws(() => assertAgentCognitoTemplate(withEnvironment(
    { COGNITO_USER_POOL_ID: COGNITO_VALUES.COGNITO_USER_POOL_ID })),
  /carries a literal value for COGNITO_USER_POOL_ID; it must resolve from \/anywear\/beta\/cognito_user_pool_id/);
  // A wrong `Default` resolves a different parameter path.
  {
    const template = deployedTemplate();
    template.Parameters.CognitoUserPoolIdParameter.Default = '/anywear/beta/other_user_pool_id';
    assert.throws(() => assertAgentCognitoTemplate(template),
      /resolves from \/anywear\/beta\/other_user_pool_id, not \/anywear\/beta\/cognito_user_pool_id/);
  }
  // A plain `String` parameter would take the default as the value.
  {
    const template = deployedTemplate();
    template.Parameters.CognitoClientIdParameter.Type = 'String';
    assert.throws(() => assertAgentCognitoTemplate(template),
      /has type String, not AWS::SSM::Parameter::Value<String>/);
  }
  // A missing name and a Ref to an undeclared parameter.
  {
    const template = deployedTemplate();
    containerOf(template).Environment = containerOf(template).Environment
      .filter((entry) => entry.Name !== 'COGNITO_CLIENT_ID');
    assert.throws(() => assertAgentCognitoTemplate(template),
      /must carry COGNITO_CLIENT_ID exactly once in the container environment \(observed 0\)/);
  }
  assert.throws(() => assertAgentCognitoTemplate(withEnvironment(
    { COGNITO_CLIENT_ID: { Ref: 'UndeclaredParameter' } })),
  /Ref to the undeclared parameter UndeclaredParameter/);
  // An identifier injected through `Secrets` is a credential, not configuration.
  {
    const template = deployedTemplate();
    containerOf(template).Secrets = [{ Name: 'COGNITO_CLIENT_ID', ValueFrom: SECRET_ARN }];
    assert.throws(() => assertAgentCognitoTemplate(template),
      /must not declare container secrets/);
  }
  // Shape refusals.
  assert.throws(() => assertAgentCognitoTemplate({}), /has no Resources to prove/);
  assert.throws(() => assertAgentCognitoTemplate({ Resources: {} }),
    /exactly one task definition/);
});

test('readAgentCognitoParameters reads both published parameters in order and returns the pair', async () => {
  const reads = [];
  const io = { async aws(args) {
    reads.push(args[args.indexOf('--name') + 1]);
    return { Parameter: { Value: args[args.indexOf('--name') + 1] === '/anywear/beta/cognito_user_pool_id'
      ? COGNITO_VALUES.COGNITO_USER_POOL_ID : COGNITO_VALUES.COGNITO_CLIENT_ID } };
  } };
  assert.deepEqual(await readAgentCognitoParameters(io), COGNITO_VALUES);
  assert.deepEqual(reads, ['/anywear/beta/cognito_user_pool_id', '/anywear/beta/cognito_client_id']);
});
