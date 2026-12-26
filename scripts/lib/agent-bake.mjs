// The agent's bounded three-signal deployment bake (Issue #415).
//
// `deploy-agent` runs this after the agent stack is terminal and `/chat/health`
// proved the deployed identity. It reuses the six-signal bake's execution path —
// the same 300-second window, alignment, probe cadence, request floor and metric
// read shapes — but it judges the three signals `AGENT_BAKE_SIGNAL_NAMES` names and
// reads the agent target group's alarms and the one `beta-anywear-agent` service.
//
// The six-signal `DEPLOYMENT_GATE_*` surface is untouched: `alb_p95_latency` still
// reads only the Service API target group, and AC28's diff stays empty.
//
// The probes are the gate's own: `/chat/readyz` is public through the verified-origin
// Agent chat rule (priority 2), and no caller exists before P5, so a bake that relied
// on live traffic would never fill the request floor. The probe path is the agent's
// readiness route, which reads
// the database — the ten `chat` tables and the `checkpoint_migrations v=5` seed —
// so the gate's own answers decide whether the deployment it qualified can serve.
// An answered status other than 200 makes `agent_target_5xx_rate` breaching; a probe
// that never answers makes it insufficient.
import {
  AGENT_BAKE_SIGNAL_NAMES,
  AGENT_BAKE_THRESHOLDS,
  AGENT_BAKE_COMPARISONS,
  DEPLOYMENT_GATE_DURATION_SECONDS,
  DEPLOYMENT_GATE_MAX_PROBES,
  DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS,
  DEPLOYMENT_GATE_REQUEST_FLOOR,
  agentAlarmName,
  agentBakeName,
} from '../../lib/contracts.mjs';
import { ecsServiceObservation, rolloutVerdict } from './ecs-rollout.mjs';
import { METRIC_PERIOD_SECONDS, findLoadBalancerDimension } from './bake-gate.mjs';

export const AGENT_PROBE_PATH = '/chat/readyz';
export const AGENT_PROBE_TIMEOUT_MS = 5_000;
export const AGENT_METRIC_PERIOD_SECONDS = 60;
export const AGENT_SERVICE_NAME = 'beta-anywear-agent';
export const AGENT_MIN_ECS_SAMPLES = 10;
const ALARM_STATE = /^(OK|ALARM|INSUFFICIENT_DATA)$/;

const iso = (milliseconds) => new Date(milliseconds).toISOString();
const fail = (message) => { throw new Error(message); };

// The two probe reasons, both derived from `AGENT_PROBE_PATH` so the constant and
// the operator string cannot desynchronise. An answered non-200 is evidence of an
// unready deployment; a probe that never answered is missing evidence instead.
const sortedStatusCodes = (statuses) => [...new Set((Array.isArray(statuses) ? statuses : [])
  .filter((status) => Number.isInteger(status) && status !== 200))].sort((left, right) => left - right);
const unreadyProbeReason = (unready, sent, statuses) => `readiness probe ${AGENT_PROBE_PATH} answered HTTP `
  + `${sortedStatusCodes(statuses).join(', ')} on ${unready} of ${sent} probes`;
const unansweredProbeReason = (unanswered, sent) => `readiness probe ${AGENT_PROBE_PATH} did not answer on ${unanswered} of ${sent} probes`;

/** The `TargetGroup` metric dimension of a target-group ARN: `targetgroup/<name>/<id>`. */
export function targetGroupDimension(targetGroupArn) {
  const match = /^arn:aws:elasticloadbalancing:[a-z0-9-]+:[0-9]{12}:targetgroup\/([^/]+)\/([a-z0-9]+)$/
    .exec(String(targetGroupArn ?? ''));
  if (!match) fail('The agent target-group ARN has no targetgroup/<name>/<id> dimension');
  return `targetgroup/${match[1]}/${match[2]}`;
}

function awsJson(runAws, args) {
  const output = runAws(args);
  if (typeof output !== 'string' || output.trim() === '') fail(`Empty AWS response for ${args.slice(0, 2).join(' ')}`);
  try { return JSON.parse(output); } catch (error) { return fail(`Unparseable AWS response for ${args.slice(0, 2).join(' ')}: ${error.message}`); }
}

function readMetric(runAws, {
  namespace, metricName, dimensions, startMs, endMs, period, statistic,
}) {
  const args = ['cloudwatch', 'get-metric-statistics', '--namespace', namespace,
    '--metric-name', metricName, '--dimensions', ...dimensions,
    '--start-time', iso(startMs), '--end-time', iso(endMs), '--period', String(period),
    ...(statistic === 'p95' ? ['--extended-statistics', 'p95'] : ['--statistics', statistic])];
  return (awsJson(runAws, args).Datapoints ?? []).map((datapoint) => {
    const value = statistic === 'p95'
      ? datapoint.ExtendedStatistics?.p95
      : datapoint[statistic];
    return typeof value === 'number' && Number.isFinite(value) ? value : fail('A CloudWatch datapoint has no numeric value');
  });
}

async function readAgentAlbMetrics(runAws, { loadBalancerDimension, targetGroupDimension: tgDimension, startMs, endMs }) {
  const dimensions = [`Name=LoadBalancer,Value=${loadBalancerDimension}`, `Name=TargetGroup,Value=${tgDimension}`];
  const at = (metricName) => readMetric(runAws, {
    namespace: 'AWS/ApplicationELB', metricName, dimensions, startMs, endMs,
    period: AGENT_METRIC_PERIOD_SECONDS, statistic: 'Sum',
  });
  const requests = at('RequestCount');
  return { target5xx: at('HTTPCode_Target_5XX_Count'), requests, datapoints: requests.length };
}

async function readAgentP95(runAws, { loadBalancerDimension, targetGroupDimension: tgDimension, startMs, endMs }) {
  const dimensions = [`Name=LoadBalancer,Value=${loadBalancerDimension}`, `Name=TargetGroup,Value=${tgDimension}`];
  return {
    seconds: readMetric(runAws, {
      namespace: 'AWS/ApplicationELB', metricName: 'TargetResponseTime', dimensions,
      startMs, endMs, period: METRIC_PERIOD_SECONDS, statistic: 'p95',
    }),
  };
}

async function readAgentEcs(runAws, cluster, at) {
  const response = awsJson(runAws, ['ecs', 'describe-services', '--cluster', cluster, '--services', AGENT_SERVICE_NAME]);
  const failures = response.failures ?? [];
  if (failures.length > 0 || !Array.isArray(response.services) || response.services.length !== 1) {
    fail(`ECS DescribeServices returned ${failures.length} failures for ${AGENT_SERVICE_NAME}`);
  }
  const service = response.services[0];
  if (service.serviceName !== AGENT_SERVICE_NAME || !Array.isArray(service.deployments) || service.deployments.length === 0) {
    fail(`ECS service ${AGENT_SERVICE_NAME} has no deployment observation`);
  }
  return { at, service: ecsServiceObservation(service) };
}

async function readAgentAlarms(runAws, names) {
  const response = awsJson(runAws, ['cloudwatch', 'describe-alarms', '--alarm-names', ...names]);
  const states = {};
  for (const alarm of response.MetricAlarms ?? []) {
    if (typeof alarm.AlarmName !== 'string' || !ALARM_STATE.test(alarm.StateValue)) continue;
    states[alarm.AlarmName] = alarm.StateValue;
  }
  return { states };
}

const thresholdOf = (name) => ({ ...AGENT_BAKE_THRESHOLDS[name] });
const comparisonOf = (name) => AGENT_BAKE_COMPARISONS[name];
const alarmEvidence = (stage, name, states) => agentAlarmName(stage, name).map((alarmName) => ({
  name: alarmName, state: states[alarmName] ?? 'INSUFFICIENT_DATA',
}));
const missingAlarm = (stage, name, states) => agentAlarmName(stage, name).some((alarmName) => states[alarmName] === undefined);
const albReads = (loadBalancerDimension, tgDimension, datapoints) => [
  { source: 'cloudwatch', namespace: 'AWS/ApplicationELB', metric_name: 'HTTPCode_Target_5XX_Count',
    dimensions: { LoadBalancer: loadBalancerDimension, TargetGroup: tgDimension }, statistic: 'Sum',
    period_seconds: AGENT_METRIC_PERIOD_SECONDS, datapoints },
  { source: 'cloudwatch', namespace: 'AWS/ApplicationELB', metric_name: 'RequestCount',
    dimensions: { LoadBalancer: loadBalancerDimension, TargetGroup: tgDimension }, statistic: 'Sum',
    period_seconds: AGENT_METRIC_PERIOD_SECONDS, datapoints },
];

function makeSignal(name, { state, value, reads, exceptions = [], alarms }) {
  return { name, state, value, threshold: thresholdOf(name), comparison: comparisonOf(name), alarms, reads, exceptions };
}

/**
 * Evaluate one agent bake from raw observations.
 *
 * Every state other than `not-breaching` fails the gate; there is no averaging and
 * no majority vote. A failed gate keeps each signal's evidence so the step log can
 * show which signal failed and that the others were healthy.
 *
 * The probe answer is judged on `agent_target_5xx_rate` before its metric reads: an
 * answered status other than `200` is `breaching` (the deployment answered and said
 * it is not ready) and a probe that never answered is `insufficient` (the evidence
 * is missing, not observed). `observations.probes` carries `unready`, `unanswered`
 * and the distinct `statuses`; the request floor, the datapoint and alarm checks
 * below are unchanged.
 */
export function evaluateAgentBake({
  stage, startedAtMs, windowSeconds = DEPLOYMENT_GATE_DURATION_SECONDS, probesSent,
  agentCommit, imageDigest, loadBalancerDimension, targetGroupDimension: tgDimension, cluster, observations,
}) {
  const endsAtMs = startedAtMs + windowSeconds * 1000;
  const alarms = observations.alarms?.states ?? {};
  const alarmFailure = observations.alarms?.error;
  const failSignal = (name, reason, value = null, reads = [], exceptions = []) => makeSignal(name, {
    state: 'insufficient', value, reads, exceptions: [reason, ...exceptions],
    alarms: alarmEvidence(stage, name, alarms),
  });
  const alarmInsufficient = (name) => alarmFailure !== undefined || missingAlarm(stage, name, alarms);
  const signals = [];

  // 1. agent_target_5xx_rate
  {
    const alb = observations.alb;
    const reads = albReads(loadBalancerDimension, tgDimension, alb?.datapoints ?? 0);
    const probes = observations.probes ?? {};
    const unready = probes.unready ?? 0;
    const unanswered = probes.unanswered ?? 0;
    // The ALB value is `null` only when the ALB read itself failed; a probe verdict
    // keeps whatever ALB evidence exists beside its own reason.
    const albValue = !alb || alb.error ? null : {
      target_5xx: alb.target5xx.reduce((sum, value) => sum + value, 0),
      request_count: alb.requests.reduce((sum, value) => sum + value, 0),
    };
    if (unready > 0) {
      // The deployment answered and said it is not ready: that is a breach, not
      // missing evidence. The probe reason is the line's first exception.
      signals.push(makeSignal('agent_target_5xx_rate', { state: 'breaching', value: albValue, reads,
        exceptions: [unreadyProbeReason(unready, probesSent, probes.statuses)],
        alarms: alarmEvidence(stage, 'agent_target_5xx_rate', alarms) }));
    } else if (unanswered > 0) {
      signals.push(failSignal('agent_target_5xx_rate',
        unansweredProbeReason(unanswered, probesSent), albValue, reads));
    } else if (!alb || alb.error) {
      signals.push(failSignal('agent_target_5xx_rate', alb?.error ?? 'agent ALB metrics were not read', null, reads));
    } else {
      const requestPeriods = alb.requests.length;
      const target5xx = albValue.target_5xx;
      const requestCount = albValue.request_count;
      const value = albValue;
      const exceptions = [];
      if (probesSent < DEPLOYMENT_GATE_REQUEST_FLOOR) {
        signals.push(failSignal('agent_target_5xx_rate',
          `only ${probesSent} probes were sent; the request floor is ${DEPLOYMENT_GATE_REQUEST_FLOOR}`, value, reads, exceptions));
      } else if (requestPeriods !== 5) {
        signals.push(failSignal('agent_target_5xx_rate',
          `RequestCount returned ${requestPeriods} of 5 one-minute datapoints`, value, reads, exceptions));
      } else if (target5xx > AGENT_BAKE_THRESHOLDS.agent_target_5xx_rate.max_5xx) {
        signals.push(makeSignal('agent_target_5xx_rate', { state: 'breaching', value, reads, exceptions,
          alarms: alarmEvidence(stage, 'agent_target_5xx_rate', alarms) }));
      } else if (requestCount < DEPLOYMENT_GATE_REQUEST_FLOOR) {
        signals.push(failSignal('agent_target_5xx_rate',
          `RequestCount ${requestCount} is below the ${DEPLOYMENT_GATE_REQUEST_FLOOR} request floor`, value, reads, exceptions));
      } else if (alarmInsufficient('agent_target_5xx_rate')) {
        signals.push(failSignal('agent_target_5xx_rate',
          alarmFailure ?? 'The deployed agent 5xx alarm was not observed', value, reads, exceptions));
      } else {
        signals.push(makeSignal('agent_target_5xx_rate', { state: 'not-breaching', value, reads, exceptions,
          alarms: alarmEvidence(stage, 'agent_target_5xx_rate', alarms) }));
      }
    }
  }

  // 2. agent_target_p95_latency
  {
    const p95 = observations.p95;
    const reads = [{ source: 'cloudwatch', namespace: 'AWS/ApplicationELB', metric_name: 'TargetResponseTime',
      dimensions: { LoadBalancer: loadBalancerDimension, TargetGroup: tgDimension }, statistic: 'p95',
      period_seconds: METRIC_PERIOD_SECONDS, datapoints: p95?.seconds?.length ?? 0 }];
    if (!p95 || p95.error) {
      signals.push(failSignal('agent_target_p95_latency', p95?.error ?? 'agent TargetResponseTime was not read', null, reads));
    } else if (p95.seconds.length !== 1) {
      signals.push(failSignal('agent_target_p95_latency',
        `TargetResponseTime returned ${p95.seconds.length} of 1 period`,
        { p95_milliseconds: p95.seconds.length ? Math.max(...p95.seconds) * 1000 : 0 }, reads));
    } else {
      const value = { p95_milliseconds: p95.seconds[0] * 1000 };
      if (value.p95_milliseconds > AGENT_BAKE_THRESHOLDS.agent_target_p95_latency.max_milliseconds) {
        signals.push(makeSignal('agent_target_p95_latency', { state: 'breaching', value, reads,
          alarms: alarmEvidence(stage, 'agent_target_p95_latency', alarms) }));
      } else if (alarmInsufficient('agent_target_p95_latency')) {
        signals.push(failSignal('agent_target_p95_latency',
          alarmFailure ?? 'The deployed agent p95 alarm was not observed', value, reads));
      } else {
        signals.push(makeSignal('agent_target_p95_latency', { state: 'not-breaching', value, reads,
          alarms: alarmEvidence(stage, 'agent_target_p95_latency', alarms) }));
      }
    }
  }

  // 3. agent_ecs_running_not_desired
  {
    const ecs = observations.ecs;
    const samples = ecs?.samples ?? [];
    const reads = [{ source: 'ecs', cluster, services: [AGENT_SERVICE_NAME], samples: samples.length }];
    const baseline = ecs?.baselineDeploymentIds;
    if (!ecs || ecs.error) {
      signals.push(failSignal('agent_ecs_running_not_desired', ecs?.error ?? 'The agent ECS service was not read', null, reads));
    } else if (samples.length < AGENT_MIN_ECS_SAMPLES) {
      signals.push(failSignal('agent_ecs_running_not_desired',
        `only ${samples.length} ECS samples were taken; ${AGENT_MIN_ECS_SAMPLES} are required`, null, reads));
    } else {
      let maxSampleGap = 0;
      for (let index = 1; index < samples.length; index += 1) {
        maxSampleGap = Math.max(maxSampleGap, samples[index].at - samples[index - 1].at);
      }
      let longestGap = 0;
      let mismatchSince = null;
      let badDeployment = false;
      const unexpectedDeployments = [];
      const verdicts = [];
      for (const sample of samples) {
        const settledId = baseline?.[0];
        const verdict = rolloutVerdict(sample.service, { nowMs: sample.at,
          baselineDeploymentIds: typeof settledId === 'string' && settledId !== '' ? [settledId] : undefined });
        verdicts.push({ at: sample.at, service: verdict.service_name, verdict: verdict.verdict,
          primary_deployment_id: verdict.deployment.primary_deployment_id,
          rollout_state: verdict.deployment.rollout_state });
        if (!verdict.deployment.settled) {
          badDeployment = true;
          unexpectedDeployments.push({ at: sample.at, service: verdict.service_name,
            condition: verdict.deployment.condition,
            primary_deployment_id: verdict.deployment.primary_deployment_id,
            baseline_deployment_id: settledId ?? null,
            rollout_state: verdict.deployment.rollout_state });
        }
        const mismatch = sample.service.running_count !== sample.service.desired_count;
        if (mismatch) {
          if (mismatchSince === null) mismatchSince = sample.at;
          longestGap = Math.max(longestGap, sample.at - mismatchSince);
        } else {
          mismatchSince = null;
        }
      }
      const last = samples[samples.length - 1];
      const value = {
        longest_gap_seconds: longestGap / 1000,
        max_sample_gap_seconds: maxSampleGap / 1000,
        samples: samples.length,
        service: last.service,
        baseline_deployment_id: baseline?.[0] ?? null,
        unexpected_deployments: unexpectedDeployments,
        verdicts,
      };
      if (maxSampleGap > AGENT_BAKE_THRESHOLDS.agent_ecs_running_not_desired.max_gap_seconds * 1000) {
        signals.push(failSignal('agent_ecs_running_not_desired',
          `ECS sampling gap ${maxSampleGap / 1000}s exceeds 120s`, value, reads));
      } else if (badDeployment || longestGap >= AGENT_BAKE_THRESHOLDS.agent_ecs_running_not_desired.max_gap_seconds * 1000) {
        signals.push(makeSignal('agent_ecs_running_not_desired', { state: 'breaching', value, reads,
          alarms: alarmEvidence(stage, 'agent_ecs_running_not_desired', alarms) }));
      } else if (alarmInsufficient('agent_ecs_running_not_desired')) {
        signals.push(failSignal('agent_ecs_running_not_desired',
          alarmFailure ?? 'The deployed agent running-not-desired alarm was not observed', value, reads));
      } else {
        signals.push(makeSignal('agent_ecs_running_not_desired', { state: 'not-breaching', value, reads,
          alarms: alarmEvidence(stage, 'agent_ecs_running_not_desired', alarms) }));
      }
    }
  }

  const passed = signals.every((signal) => signal.state === 'not-breaching');
  return {
    name: agentBakeName(stage),
    result: passed ? 'passed' : 'failed',
    started_at: iso(startedAtMs),
    ended_at: iso(endsAtMs),
    duration_seconds: windowSeconds,
    agent_commit: agentCommit,
    image_digest: imageDigest,
    target_group: tgDimension,
    probe: { interval_seconds: DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS,
      probes_sent: probesSent, request_floor: DEPLOYMENT_GATE_REQUEST_FLOOR, path: AGENT_PROBE_PATH },
    signals,
  };
}

/** The failing signals' one labelled step-log line each. */
export function agentBakeFailureLines(gate) {
  return (gate?.signals ?? []).filter((signal) => signal && signal.state !== 'not-breaching').map((signal) => {
    const reason = Array.isArray(signal.exceptions) && signal.exceptions.length > 0
      ? ` reason=${String(signal.exceptions[0]).replace(/\s+/g, ' ')}` : '';
    const value = signal.value && typeof signal.value === 'object' ? JSON.stringify(signal.value) : String(signal.value);
    return `agent-bake signal=${signal.name} state=${signal.state} value=${value} `
      + `threshold=${JSON.stringify(signal.threshold)} target=${gate.target_group} probe=${gate.probe.path}${reason}`;
  });
}

/** The one-line summary the deploy step throws. */
export function agentBakeFailureSummary(gate) {
  const names = (gate?.signals ?? []).filter((signal) => signal && signal.state !== 'not-breaching').map((signal) => signal.name);
  return `The 300-second agent bake failed (${names.length} of ${AGENT_BAKE_SIGNAL_NAMES.length} signals) `
    + `probing readiness at GET ${gate.probe.path}: ${names.join(', ')}`;
}

/**
 * Run the live 300-second agent bake and return its gate block either way.
 *
 * `targetGroupArn` is the Runtime stack's `AgentTargetGroupArn`; the load-balancer
 * dimension is read from the Runtime stack the same way the six-signal bake reads
 * it. The caller logs the verdict and fails the step on a failed block.
 */
export async function runAgentBakeGate(options) {
  const {
    stage, apiBaseUrl, cluster, agentCommit, imageDigest, targetGroupArn, runtimeStack,
    baselineDeploymentIds,
    now = () => Date.now(),
    sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    fetchImpl = globalThis.fetch,
    runAws = undefined,
  } = options;
  if (typeof fetchImpl !== 'function') fail('A fetch implementation is required');
  if (typeof runAws !== 'function') fail('An AWS runner is required');
  const startedAtMs = Math.ceil(now() / (DEPLOYMENT_GATE_DURATION_SECONDS * 1000)) * DEPLOYMENT_GATE_DURATION_SECONDS * 1000;
  const endsAtMs = startedAtMs + DEPLOYMENT_GATE_DURATION_SECONDS * 1000;
  if (typeof apiBaseUrl !== 'string' || !/^https:\/\//.test(apiBaseUrl)) fail('Invalid deployed agent endpoint');
  const tgDimension = targetGroupDimension(targetGroupArn);
  const loadBalancerDimension = await findLoadBalancerDimension(runAws, runtimeStack);
  const alarmNames = AGENT_BAKE_SIGNAL_NAMES.flatMap((name) => agentAlarmName(stage, name));

  let probesSent = 0;
  let unready = 0;
  let unanswered = 0;
  const statuses = new Set();
  const ecsSamples = [];
  let ecsError;
  const ticks = Math.floor((DEPLOYMENT_GATE_DURATION_SECONDS * 1000) / (DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS * 1000));
  for (let tick = 0; tick < Math.min(ticks, DEPLOYMENT_GATE_MAX_PROBES); tick += 1) {
    const target = startedAtMs + tick * DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS * 1000;
    if (target > now()) await sleep(target - now());
    if (now() >= endsAtMs) break;
    probesSent += 1;
    try {
      const response = await fetchImpl(`${apiBaseUrl}${AGENT_PROBE_PATH}`, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(AGENT_PROBE_TIMEOUT_MS),
      });
      await response.arrayBuffer();
      if (response.status !== 200) {
        unready += 1;
        statuses.add(response.status);
      }
    } catch {
      unanswered += 1;
    }
    if (tick % 2 === 0) {
      const at = now();
      try { ecsSamples.push(await readAgentEcs(runAws, cluster, at)); } catch (error) { ecsError ??= error.message; }
    }
  }

  let alb;
  let p95;
  for (;;) {
    try {
      alb = await readAgentAlbMetrics(runAws, { loadBalancerDimension, targetGroupDimension: tgDimension,
        startMs: startedAtMs, endMs: endsAtMs });
    } catch (error) {
      alb = { error: error.message, datapoints: 0, target5xx: [], requests: [] };
    }
    try {
      p95 = await readAgentP95(runAws, { loadBalancerDimension, targetGroupDimension: tgDimension,
        startMs: startedAtMs, endMs: endsAtMs });
    } catch (error) {
      p95 = { error: error.message, seconds: [] };
    }
    if (!alb.error && alb.datapoints === 5 && !p95.error && p95.seconds.length === 1) break;
    if (now() >= endsAtMs + 180_000) break;
    await sleep(Math.min(15_000, endsAtMs + 180_000 - now()));
  }

  let alarmObservation;
  try { alarmObservation = await readAgentAlarms(runAws, alarmNames); }
  catch (error) { alarmObservation = { error: error.message, states: {} }; }

  return evaluateAgentBake({
    stage, startedAtMs, probesSent, agentCommit, imageDigest,
    loadBalancerDimension, targetGroupDimension: tgDimension, cluster,
    observations: {
      alb, p95, alarms: alarmObservation,
      ecs: { samples: ecsSamples, baselineDeploymentIds,
        ...(ecsError === undefined ? {} : { error: ecsError }) },
      probes: { unready, unanswered, statuses: [...statuses] },
    },
  });
}
