import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAgentBake, targetGroupDimension } from '../../scripts/lib/agent-bake.mjs';
import { AGENT_BAKE_SIGNAL_NAMES, AGENT_BAKE_THRESHOLDS } from '../../lib/contracts.mjs';

// Issue #415: the three-signal agent bake. The six-signal `DEPLOYMENT_GATE_*`
// surface is untouched — this gate judges exactly the three agent signals and fails
// on a breach or on missing evidence exactly like the Service bake.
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
