import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  deployAgent, agentCdkDeployArguments, AGENT_DEPLOY_PARAMETER_KEYS, judgeAgentChangeSet, readChatHealth,
} from '../../scripts/lib/agent-deploy.mjs';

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
  service_contract: { api_commit: API_COMMIT, client_version: 13 },
  service_source: { service_commit: SERVICE_COMMIT },
});
const env = () => ({ GITHUB_RUN_ID: '77', INFRA_RETENTION_PROTECTION: 'true' });
const inputs = () => ({ agentArtifactTag: TAG, agentCommit: AGENT_COMMIT, serviceCommit: SERVICE_COMMIT });

function fakeIo({ changeSet } = {}) {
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
      if (args[0] === 'ssm') return { Parameter: { Value: API_BASE_URL } };
      if (args[0] === 'ecr') return { imageDetails: [{ imageDigest: IMAGE_DIGEST, imageTags: [TAG] }] };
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
        return { TemplateBody: JSON.stringify({ Resources: {} }) };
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
  serviceFloor: async () => 13,
};

test('a pair mismatch creates no change set and starts no task', async () => {
  for (const [label, github, floor, pattern] of [
    ['api_commit', async () => ({ type: 'submodule', sha: 'f'.repeat(40) }), 13, /pair check refused/],
    ['client_version', async () => ({ type: 'submodule', sha: API_COMMIT }), 14, /pair check refused/],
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
    serviceFloor: async () => 13 }), /pair check refused/);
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
  assert.match(script, /if \$role == "agent-verify" then \["schema-journal"\] else \[\] end/);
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
  service_contract: { api_commit: API_COMMIT, client_version: 13 }, minimum_client_version: 13 });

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
    minimum_client_version: 13,
    template_parameters: {
      AgentImageDigest: IMAGE_DIGEST,
      AgentCommitSha: AGENT_COMMIT,
      AgentTargetGroupArn: TARGET_GROUP_ARN,
      AgentDatabaseSecretArn: SECRET_ARN,
    },
  });
  assert.deepEqual(JSON.parse(healthLine).service_contract, { api_commit: API_COMMIT, client_version: 13 });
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
      service_contract: { api_commit: 'e'.repeat(40), client_version: 13 } }],
  ]) {
    await assert.rejects(readChatHealth(API_BASE_URL, expected, { timeoutMs: 1,
      fetchImpl: async (url) => {
        assert.equal(url, `${API_BASE_URL}/chat/health`);
        return { ok: true, status: 200, json: async () => altered };
      } }), new RegExp(`/chat/health identity differs: ${escapeRegExp(field)} `), field);
  }
});
