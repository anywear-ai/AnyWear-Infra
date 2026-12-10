import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_PROBE_PATH, AGENT_PROBE_TIMEOUT_MS, agentBakeFailureLines, agentBakeFailureSummary,
  evaluateAgentBake, runAgentBakeGate, targetGroupDimension,
} from '../../scripts/lib/agent-bake.mjs';
import {
  AGENT_BAKE_SIGNAL_NAMES, AGENT_BAKE_THRESHOLDS,
  DEPLOYMENT_GATE_DURATION_SECONDS, DEPLOYMENT_GATE_MAX_PROBES,
  DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS, DEPLOYMENT_GATE_REQUEST_FLOOR,
} from '../../lib/contracts.mjs';

// Issue #415: the three-signal agent bake. The six-signal `DEPLOYMENT_GATE_*`
// surface is untouched — this gate judges exactly the three agent signals and fails
// on a breach or on missing evidence exactly like the Service bake.
//
// Issue #437: the bake's probes go to the agent's readiness route (`GET
// /chat/readyz`), and their own answers decide `agent_target_5xx_rate`: an answered
// status other than 200 is `breaching`, a probe that never answered is
// `insufficient`, and the gate block, the failure line and the summary name the
// probed path.
const START = Date.parse('2026-12-08T00:00:00.000Z');
const TARGET_GROUP = 'arn:aws:elasticloadbalancing:ap-east-1:650880818323:targetgroup/beta-anywear-agent/0123456789abcdef';
const TARGET_GROUP_DIMENSION = 'targetgroup/beta-anywear-agent/0123456789abcdef';
const LB_DIMENSION = 'app/beta-anywear-api/0123456789abcdef';
const AGENT_COMMIT = 'b'.repeat(40);
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;

const observation = (at) => ({
  at,
  service: {
    service_name: 'beta-anywear-agent', status: 'ACTIVE',
    task_definition: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:3',
    running_count: 1, desired_count: 1, pending_count: 0, failed_tasks: 0, deployment_count: 1,
    rollout_state: 'COMPLETED', primary_deployment_id: 'ecs-svc/1',
    newest_deployment_created_at: '2026-12-07T23:55:00.000Z',
    deployments: [{ id: 'ecs-svc/1', status: 'PRIMARY', rollout_state: 'COMPLETED', rollout_state_reason: null,
      created_at: '2026-12-07T23:55:00.000Z', updated_at: '2026-12-07T23:56:00.000Z',
      task_definition: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:3',
      running_count: 1, desired_count: 1, pending_count: 0, failed_tasks: 0 }],
  },
});
const samples = (count = 10) => Array.from({ length: count }, (_, index) => observation(START + index * 30_000));
const alarms = (state = 'OK') => ({ states: Object.fromEntries(AGENT_BAKE_SIGNAL_NAMES.map((name) => [
  { agent_target_5xx_rate: 'beta-anywear-agent-5xx', agent_target_p95_latency: 'beta-anywear-agent-p95-latency',
    agent_ecs_running_not_desired: 'beta-anywear-agent-running-not-desired' }[name], state])) });
const observations = (overrides = {}) => ({
  alb: { target5xx: [0, 0, 0, 0, 0], requests: [4, 4, 4, 4, 4], datapoints: 5 },
  p95: { seconds: [0.4] },
  ecs: { samples: samples(), baselineDeploymentIds: ['ecs-svc/1'] },
  alarms: alarms(),
  probes: { sent: 20, failed: 0 },
  ...overrides,
});
const evaluate = (overrides = {}) => evaluateAgentBake({
  stage: 'beta', startedAtMs: START, probesSent: 20, agentCommit: AGENT_COMMIT, imageDigest: IMAGE_DIGEST,
  loadBalancerDimension: LB_DIMENSION, targetGroupDimension: TARGET_GROUP_DIMENSION,
  cluster: 'beta-anywear', observations: observations(overrides),
});

test('the agent bake judges exactly the three contract signals', () => {
  assert.deepEqual([...AGENT_BAKE_SIGNAL_NAMES],
    ['agent_target_5xx_rate', 'agent_target_p95_latency', 'agent_ecs_running_not_desired']);
  const gate = evaluate();
  assert.equal(gate.name, 'beta-anywear-agent-bake');
  assert.equal(gate.result, 'passed');
  assert.equal(gate.duration_seconds, 300);
  assert.equal(gate.target_group, TARGET_GROUP_DIMENSION);
  assert.deepEqual(gate.signals.map((signal) => signal.name), [...AGENT_BAKE_SIGNAL_NAMES]);
  assert.deepEqual(gate.signals.map((signal) => signal.state), ['not-breaching', 'not-breaching', 'not-breaching']);
  assert.deepEqual(gate.signals.map((signal) => signal.threshold), [
    { ...AGENT_BAKE_THRESHOLDS.agent_target_5xx_rate },
    { ...AGENT_BAKE_THRESHOLDS.agent_target_p95_latency },
    { ...AGENT_BAKE_THRESHOLDS.agent_ecs_running_not_desired },
  ]);
  assert.equal(targetGroupDimension(TARGET_GROUP), TARGET_GROUP_DIMENSION);
});

test('a 5xx, a latency breach and a missing alarm each fail the agent bake', () => {
  const fiveHundreds = evaluate({ alb: { target5xx: [1, 0, 0, 0, 0], requests: [4, 4, 4, 4, 4], datapoints: 5 } });
  assert.equal(fiveHundreds.result, 'failed');
  assert.equal(fiveHundreds.signals[0].state, 'breaching');
  assert.deepEqual(fiveHundreds.signals[0].value, { target_5xx: 1, request_count: 20 });

  const slow = evaluate({ p95: { seconds: [6] } });
  assert.equal(slow.result, 'failed');
  assert.equal(slow.signals[1].state, 'breaching');
  assert.deepEqual(slow.signals[1].value, { p95_milliseconds: 6000 });

  const noAlarm = evaluate({ alarms: { states: {} } });
  assert.equal(noAlarm.result, 'failed');
  assert.deepEqual(noAlarm.signals.map((signal) => signal.state), ['insufficient', 'insufficient', 'insufficient']);
  assert.match(noAlarm.signals[0].exceptions[0], /alarm was not observed/);
});

test('the request floor and the evidence floors are insufficient, never breaching', () => {
  const floor = evaluate({ alb: { target5xx: [0, 0, 0, 0, 0], requests: [1, 1, 1, 1, 1], datapoints: 5 } });
  assert.equal(floor.result, 'failed');
  assert.equal(floor.signals[0].state, 'insufficient');
  assert.match(floor.signals[0].exceptions[0], /below the 15 request floor/);

  const probes = evaluateAgentBake({
    stage: 'beta', startedAtMs: START, probesSent: 3, agentCommit: AGENT_COMMIT, imageDigest: IMAGE_DIGEST,
    loadBalancerDimension: LB_DIMENSION, targetGroupDimension: TARGET_GROUP_DIMENSION,
    cluster: 'beta-anywear', observations: observations({ probes: { sent: 3, failed: 1 } }),
  });
  assert.equal(probes.result, 'failed');
  assert.equal(probes.signals[0].state, 'insufficient');
  assert.match(probes.signals[0].exceptions[0], /only 3 probes were sent/);

  const short = evaluate({ ecs: { samples: samples(4), baselineDeploymentIds: ['ecs-svc/1'] } });
  assert.equal(short.result, 'failed');
  assert.equal(short.signals[2].state, 'insufficient');
  assert.match(short.signals[2].exceptions[0], /only 4 ECS samples/);
});

// --------------------------------------------------------------------------
// Issue #437: the readiness probe and the answers it judges

const API_BASE_URL = 'https://api.example.test';
const RUNTIME_STACK = 'AnyWearRuntimeStack-beta';
const LB_ARN = 'arn:aws:elasticloadbalancing:ap-east-1:650880818323:loadbalancer/app/beta-anywear-api/0123456789abcdef';
const statusResponse = (status) => ({ status, ok: status >= 200 && status < 300, arrayBuffer: async () => new ArrayBuffer(0) });

// The minimal read-only AWS fake `runAgentBakeGate` needs: one load balancer
// resource, the 5xx/RequestCount/TargetResponseTime reads, the three alarms and one
// healthy `DescribeServices` row in the AWS field names ECS returns. `runAws` is the
// synchronous `aws` CLI runner shape the bake reads.
function runAwsFake({ requests = 4 } = {}) {
  return (args) => {
    if (args[0] === 'cloudformation' && args[1] === 'list-stack-resources') {
      return JSON.stringify({ StackResourceSummaries: [{
        ResourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer', PhysicalResourceId: LB_ARN }] });
    }
    if (args[0] === 'cloudwatch' && args[1] === 'get-metric-statistics') {
      const metric = args[args.indexOf('--metric-name') + 1];
      if (metric === 'HTTPCode_Target_5XX_Count') {
        return JSON.stringify({ Datapoints: Array.from({ length: 5 }, () => ({ Sum: 0 })) });
      }
      if (metric === 'RequestCount') {
        return JSON.stringify({ Datapoints: Array.from({ length: 5 }, () => ({ Sum: requests })) });
      }
      if (metric === 'TargetResponseTime') return JSON.stringify({ Datapoints: [{ ExtendedStatistics: { p95: 0.4 } }] });
    }
    if (args[0] === 'ecs' && args[1] === 'describe-services') {
      return JSON.stringify({ services: [{
        serviceName: 'beta-anywear-agent', status: 'ACTIVE',
        taskDefinition: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:3',
        runningCount: 1, desiredCount: 1, pendingCount: 0, failedTasks: 0,
        deployments: [{ id: 'ecs-svc/1', status: 'PRIMARY', rolloutState: 'COMPLETED',
          taskDefinition: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:3',
          createdAt: '2026-12-07T23:55:00.000Z', updatedAt: '2026-12-07T23:56:00.000Z',
          runningCount: 1, desiredCount: 1, pendingCount: 0, failedTasks: 0 }] }] });
    }
    if (args[0] === 'cloudwatch' && args[1] === 'describe-alarms') {
      return JSON.stringify({ MetricAlarms: ['agent-5xx', 'agent-p95-latency', 'agent-running-not-desired']
        .map((suffix) => ({ AlarmName: `beta-anywear-${suffix}`, StateValue: 'OK' })) });
    }
    throw new Error(`unexpected AWS call ${args.slice(0, 2).join(' ')}`);
  };
}

// The bake's virtual clock: `now`/`sleep` share one deterministic timeline, so the
// 300-second window and its 20 probes run without waiting. Every fetch is recorded
// with its URL and request options.
async function runAgentGate(fetchImpl) {
  let clock = START;
  const fetchCalls = [];
  const gate = await runAgentBakeGate({
    stage: 'beta', apiBaseUrl: API_BASE_URL, cluster: 'beta-anywear',
    agentCommit: AGENT_COMMIT, imageDigest: IMAGE_DIGEST, targetGroupArn: TARGET_GROUP,
    runtimeStack: RUNTIME_STACK, baselineDeploymentIds: ['ecs-svc/1'],
    now: () => clock,
    sleep: async (milliseconds) => { clock += milliseconds; },
    fetchImpl: async (url, options) => { fetchCalls.push([url, options]); return fetchImpl(url, options); },
    runAws: runAwsFake(),
  });
  return { gate, fetchCalls };
}

test('the agent bake probes the readiness route', () => {
  assert.equal(AGENT_PROBE_PATH, '/chat/readyz');
});

test('20 probes all go to GET /chat/readyz and a non-200 answer breaches the request signal', async () => {
  const { gate, fetchCalls } = await runAgentGate(async () => statusResponse(503));
  assert.equal(fetchCalls.length, 20, 'the bake sends its 20 probes');
  for (const [url, options] of fetchCalls) {
    assert.equal(url, `${API_BASE_URL}/chat/readyz`);
    assert.notEqual(url, `${API_BASE_URL}/chat/health`);
    assert.equal(options.method, 'GET');
    assert.equal('headers' in options, false, 'the readiness probe carries no headers');
    assert.equal('authorization' in options, false, 'the readiness probe carries no authorization');
  }
  assert.equal(new Set(fetchCalls.map(([url]) => url)).size, 1, 'every probe uses the same URL');
  assert.equal(gate.result, 'failed');
  const request = gate.signals[0];
  assert.equal(request.name, 'agent_target_5xx_rate');
  assert.equal(request.state, 'breaching');
  assert.equal(request.exceptions[0], 'readiness probe /chat/readyz answered HTTP 503 on 20 of 20 probes');
  assert.deepEqual(request.value, { target_5xx: 0, request_count: 20 }, 'the ALB evidence stays beside the probe reason');
  assert.deepEqual(gate.signals.slice(1).map((signal) => signal.state), ['not-breaching', 'not-breaching']);
  assert.equal(gate.probe.path, '/chat/readyz');
  assert.equal(gate.probe.probes_sent, 20);
});

test('a 200 on every probe passes the bake and its gate block names the readiness path', async () => {
  const { gate, fetchCalls } = await runAgentGate(async () => statusResponse(200));
  assert.equal(fetchCalls.length, 20);
  assert.ok(fetchCalls.every(([url]) => url === `${API_BASE_URL}/chat/readyz`));
  assert.equal(gate.result, 'passed');
  assert.equal(gate.probe.path, '/chat/readyz');
  assert.deepEqual(gate.signals.map((signal) => signal.state), ['not-breaching', 'not-breaching', 'not-breaching']);
  assert.deepEqual(agentBakeFailureLines(gate), []);
});

test('a probe that never answers is insufficient evidence, not a breach', async () => {
  const { gate, fetchCalls } = await runAgentGate(async () => {
    throw new Error('The operation was aborted due to timeout');
  });
  assert.equal(fetchCalls.length, 20);
  assert.equal(gate.result, 'failed');
  const request = gate.signals[0];
  assert.equal(request.name, 'agent_target_5xx_rate');
  assert.equal(request.state, 'insufficient');
  assert.equal(request.exceptions[0], 'readiness probe /chat/readyz did not answer on 20 of 20 probes');
  assert.deepEqual(gate.signals.slice(1).map((signal) => signal.state), ['not-breaching', 'not-breaching']);
});

test('the failure line and the summary name the readiness route', () => {
  const gate = evaluate({ probes: { unready: 20, unanswered: 0, statuses: [503] } });
  const lines = agentBakeFailureLines(gate);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes('probe=/chat/readyz'), 'the line names the probed path');
  assert.ok(lines[0].endsWith(`target=${TARGET_GROUP_DIMENSION} probe=/chat/readyz `
    + 'reason=readiness probe /chat/readyz answered HTTP 503 on 20 of 20 probes'), lines[0]);
  assert.equal(agentBakeFailureSummary(gate),
    'The 300-second agent bake failed (1 of 3 signals) probing readiness at GET /chat/readyz: agent_target_5xx_rate');
});

test('the frozen bake surface keeps its recorded values', () => {
  assert.deepEqual({ ...AGENT_BAKE_THRESHOLDS.agent_target_5xx_rate }, { max_5xx: 0, min_requests: 15 });
  assert.deepEqual({ ...AGENT_BAKE_THRESHOLDS.agent_target_p95_latency }, { max_milliseconds: 5000 });
  assert.deepEqual({ ...AGENT_BAKE_THRESHOLDS.agent_ecs_running_not_desired }, { max_gap_seconds: 120 });
  assert.deepEqual([...AGENT_BAKE_SIGNAL_NAMES],
    ['agent_target_5xx_rate', 'agent_target_p95_latency', 'agent_ecs_running_not_desired']);
  assert.equal(DEPLOYMENT_GATE_DURATION_SECONDS, 300);
  assert.equal(DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS, 15);
  assert.equal(DEPLOYMENT_GATE_MAX_PROBES, 20);
  assert.equal(DEPLOYMENT_GATE_REQUEST_FLOOR, 15);
  assert.equal(AGENT_PROBE_TIMEOUT_MS, 5000);
});
