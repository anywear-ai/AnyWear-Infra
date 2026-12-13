import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeIo, validateOperationInputs, deleteOperationStack,
  resolveServiceImageDigest, runOperation, serviceImageTag } from '../../scripts/runtime-operation.mjs';
import { SCHEMA_READER_REFUSAL_ACTIONS } from '../../scripts/lib/schema-gate.mjs';
import { AGENT_SELECTED_DIRECTORY } from '../../scripts/lib/agent-release.mjs';
import { runtimeStack } from '../../scripts/lib/one-writer.mjs';

const egressStack = 'AnyWearEgressStack-beta';
const allocationId = 'eipalloc-0a5198fb91b876949';
const serviceCommit = 'b'.repeat(40);
const imageDigest = `sha256:${'9'.repeat(64)}`;
const env = {
  GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265',
  GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main',
  AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1', ENABLE_BETA_MUTATION: 'true',
  INFRA_OPERATION: 'deploy-egress', INFRA_RETENTION_PROTECTION: 'true',
};
const stackAbsence = stackName => Object.assign(new Error(`aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${stackName} does not exist`), {
  stderr: `aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${stackName} does not exist`,
});

// Issue #415: `deploy-agent`'s input shape is decided in the credential-free
// preflight. It takes exactly the agent identity plus the Service provenance, must
// keep the protected retention context, and accepts no entry event, no dispatching
// run, no Service artifact tag and no Client publication identity.
test('deploy-agent takes exactly the agent identity and the protected retention context', () => {
  const agentCommit = 'c'.repeat(40);
  const base = { ...env, INFRA_OPERATION: 'deploy-agent', TESTER_EMAILS: '[]',
    AGENT_ARTIFACT_TAG: `agent-artifacts-${agentCommit}`, AGENT_COMMIT: agentCommit, SERVICE_COMMIT: serviceCommit,
    SERVICE_ARTIFACT_TAG: '', DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: '' };
  assert.doesNotThrow(() => validateOperationInputs(base));
  assert.throws(() => validateOperationInputs({ ...base, INFRA_RETENTION_PROTECTION: 'false' }),
    /Only deployment and release recovery may vary retention protection/);
  assert.throws(() => validateOperationInputs({ ...base, DELIVERY_TRIGGER: 'deploy' }),
    /deploy-agent accepts no entry event/);
  assert.throws(() => validateOperationInputs({ ...base,
    DISPATCHED_BY: 'https://github.com/anywear-ai/AnyWear-Service/actions/runs/1' }),
  /deploy-agent accepts no dispatched_by/);
  assert.throws(() => validateOperationInputs({ ...base, SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}` }),
    /accepts no service_artifact_tag/);
  assert.throws(() => validateOperationInputs({ ...base, AGENT_COMMIT: 'not-a-commit' }), /Invalid agent_commit/);
  assert.throws(() => validateOperationInputs({ ...base, CLIENT_RUN_ID: '1' }),
    /accepts no client_run_id/);
  // The identity belongs to `deploy-agent` alone.
  assert.throws(() => validateOperationInputs({ ...env, INFRA_OPERATION: 'migrate', TESTER_EMAILS: '[]',
    SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit,
    AGENT_ARTIFACT_TAG: `agent-artifacts-${agentCommit}`, AGENT_COMMIT: agentCommit }),
  /Only deploy-agent and read-agent-run take an agent artifact identity/);
});

// Issue #382: the identity phase is one fact, not a switch. The dispatch input and
// its env mapping are deleted, so any value at all is refused in the
// credential-free preflight, before a session; only its absence passes.
test('a present identity phase is refused before any credential', () => {
  const accepted = { ...env, INFRA_OPERATION: 'deploy-egress', TESTER_EMAILS: '[]' };
  assert.doesNotThrow(() => validateOperationInputs(accepted));
  // The input's absence is the only accepted state.
  assert.doesNotThrow(() => validateOperationInputs({ ...accepted, INFRA_IDENTITY_PHASE: undefined }));
  for (const value of ['roles-added', 'legacy', 'retired', 'invalid', '', 'true']) {
    assert.throws(() => validateOperationInputs({ ...accepted, INFRA_IDENTITY_PHASE: value }),
      /INFRA_IDENTITY_PHASE was removed: the identity phase is fixed at roles-added/, value);
  }
  // The two operations that must run with no phase input at all pass: `state`
  // (read-only) and `publish-client`.
  assert.doesNotThrow(() => validateOperationInputs({ ...env, INFRA_OPERATION: 'state',
    GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/runtime.yml@refs/heads/main',
    TESTER_EMAILS: '[]' }));
  assert.doesNotThrow(() => validateOperationInputs({ ...env, INFRA_OPERATION: 'publish-client',
    TESTER_EMAILS: '[]', DELIVERY_TRIGGER: 'manual',
    CLIENT_RUN_ID: '40123456789', CLIENT_RUN_ATTEMPT: '1', CLIENT_BUNDLE_DIGEST: 'd'.repeat(64) }));
});

// Issue #254: both Base-deploying operations resolve the origin through
// `readApiOrigin` (the live `ApiOriginDomainName` parameter while the Runtime
// stack is absent) and pass it as the `ApiOriginDomainName` stack parameter, never
// as the old `-c apiOriginDomainName` synthesis context.
test('a Base deploy passes the live Base parameter as the ApiOriginDomainName parameter', async () => {
  const liveOrigin = 'beta-anywear-api-0123456789.ap-east-1.elb.amazonaws.com';
  for (const operation of ['deploy-platform', 'restore-release']) {
    const changedStacks = [];
    const calls = [];
    const run = async (command, args) => {
      if (command === 'npx') { calls.push({ command, args }); return { stdout: '', stderr: '' }; }
      if (command !== 'aws') throw new Error(`Unexpected command ${command}`);
      if (args[0] === 'sts' && args[1] === 'get-caller-identity') {
        return { stdout: JSON.stringify({ Account: '111111111111' }) };
      }
      if (args[0] === 'cloudformation' && args[1] === 'describe-stacks') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === runtimeStack) throw stackAbsence(name);
        if (name === 'AnyWearPlatformStack-beta') {
          return { stdout: JSON.stringify({ Stacks: [{ StackName: 'AnyWearPlatformStack-beta',
            StackStatus: 'UPDATE_COMPLETE',
            Parameters: [{ ParameterKey: 'BootstrapVersion', ParameterValue: '7' },
              { ParameterKey: 'ApiOriginDomainName', ParameterValue: liveOrigin }] }] }) };
        }
      }
      throw new Error(`Unexpected AWS call ${args.join(' ')}`);
    };
    const io = await createRuntimeIo({ ...env, INFRA_OPERATION: operation, TESTER_EMAILS: '[]',
      SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit }, {
      purpose: 'operation', run, changedStacks,
      assume: async () => ({ AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'y', AWS_SESSION_TOKEN: 'z' }),
      directory: '/verified',
    });
    // The fake's foreign account refuses the post-deploy retention read, so the
    // assertion is on the deploy arguments the run already issued.
    await assert.rejects(io.deploy('AnyWearPlatformStack-beta'), /Unexpected Beta log retention account/);
    const deploy = calls.find(call => call.command === 'npx');
    assert.ok(deploy, operation);
    const parameter = deploy.args.indexOf('--parameters');
    assert.ok(parameter > 0, `${operation}: the origin travels as a stack parameter`);
    assert.equal(deploy.args[parameter + 1], `ApiOriginDomainName=${liveOrigin}`, operation);
    assert.equal(deploy.args.some(arg => arg.startsWith('apiOriginDomainName=')), false,
      `${operation}: the deleted synthesis context is not passed`);
    assert.deepEqual(changedStacks, ['AnyWearPlatformStack-beta'], operation);
  }
});

// The destroy releases the stack-owned EIP with the stack, so delete-egress still
// reads the allocation the stack reports before it destroys anything: a stack that
// cannot name its own EIP refuses instead of releasing an unknown address.
test('delete-egress proves the EIP allocation before destroying the stack', async () => {
  const destroyed = [];
  const io = {
    async aws(args) {
      const name = args[args.indexOf('--stack-name') + 1];
      if (name === runtimeStack) throw stackAbsence(name);
      if (name === egressStack) {
        return { Stacks: [{ StackName: egressStack, StackStatus: 'UPDATE_COMPLETE',
          Outputs: [{ OutputKey: 'EgressNatEipAllocationId', OutputValue: allocationId }] }] };
      }
      throw new Error(`Unexpected stack ${name}`);
    },
    // Issue #415: the agent stack is read through the deploy session and is absent
    // here, which is the normal precondition for deleting Egress.
    async awsAs(session, args) {
      assert.equal(session, 'deploy');
      assert.equal(args[args.indexOf('--stack-name') + 1], 'AnyWearAgentRuntimeStack-beta');
      const stackName = 'AnyWearAgentRuntimeStack-beta';
      const stderr = `aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${stackName} does not exist`;
      throw Object.assign(new Error(stderr), { stderr });
    },
    async destroy(stack) { destroyed.push(stack); },
  };
  assert.equal(await deleteOperationStack(io, 'delete-egress'), egressStack);
  assert.deepEqual(destroyed, [egressStack]);
  const withoutOutput = { ...io, async aws(args) {
    const name = args[args.indexOf('--stack-name') + 1];
    if (name === runtimeStack) throw stackAbsence(name);
    return { Stacks: [{ StackName: egressStack, StackStatus: 'UPDATE_COMPLETE', Outputs: [] }] };
  } };
  await assert.rejects(deleteOperationStack(withoutOutput, 'delete-egress'),
    /requires the EgressNatEipAllocationId output/);
});

// #193: a release operation resolves the deployed image digest from the immutable
// ECR tag Service's deploy chain pushes for one Service commit.
test('a release operation resolves the immutable ECR tag to its image digest', async () => {
  const tag = `service-artifacts-${serviceCommit}`;
  const calls = [];
  const io = { async aws(args) { calls.push(args); return { imageDetails: [{ imageDigest, imageTags: [tag] }] }; } };
  assert.equal(serviceImageTag(serviceCommit), tag);
  assert.equal(await resolveServiceImageDigest(io, serviceCommit), imageDigest);
  assert.deepEqual(calls, [['ecr', 'describe-images', '--repository-name', 'beta-anywear-service',
    '--image-ids', `imageTag=${tag}`]]);
});

test('a missing, ambiguous or malformed ECR tag fails before the deploy', async () => {
  const tag = `service-artifacts-${serviceCommit}`;
  const cases = [
    ['missing', { imageDetails: [] }, new RegExp(`ECR tag ${tag} does not resolve to exactly one image`)],
    ['absent', {}, new RegExp(`ECR tag ${tag} does not resolve to exactly one image`)],
    ['ambiguous', { imageDetails: [{ imageDigest, imageTags: [tag] },
      { imageDigest: `sha256:${'8'.repeat(64)}`, imageTags: [tag] }] }, new RegExp(`ECR tag ${tag} does not resolve`)],
    ['another tag', { imageDetails: [{ imageDigest, imageTags: ['service-artifacts-deadbeef'] }] },
      new RegExp(`ECR tag ${tag} does not name the resolved image`)],
    ['malformed digest', { imageDetails: [{ imageDigest: 'sha256:short', imageTags: [tag] }] },
      new RegExp(`Invalid ECR tag ${tag} image digest`)],
  ];
  for (const [label, response, pattern] of cases) {
    await assert.rejects(resolveServiceImageDigest({ aws: async () => response }, serviceCommit), pattern, label);
  }
});

// Issue #194: the non-throwing one-shot probe. `deploy-runtime` needs the verify
// task's container exit code as a *result* (the gate names the refusal from that
// code), so the probe returns it instead of turning a non-zero read into a
// launcher crash. The launch, authorization, unique identity, STOPPED,
// image-digest and command checks are the same ones `oneShot` performs and still
// throw.
const verifyEnv = {
  GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265',
  GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '2',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main',
  AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1', ENABLE_BETA_MUTATION: 'true',
  INFRA_OPERATION: 'deploy-runtime', INFRA_RETENTION_PROTECTION: 'true',
  DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: '',
  SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit,
};
const revision = { commit: serviceCommit, digest: imageDigest };
const verifyTaskArn = `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'a'.repeat(32)}`;
const verifyDefinitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:7';
const verifyTask = (exitCode, digest = imageDigest) => ({
  taskArn: verifyTaskArn, clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear',
  lastStatus: 'STOPPED', taskDefinitionArn: verifyDefinitionArn,
  containers: [{ name: 'OneShot', exitCode, imageDigest: digest }],
});
const verifyDefinition = (command = ['node', 'dist/verify.js', 'schema-journal']) => ({
  family: 'beta-anywear-verify', taskDefinitionArn: verifyDefinitionArn,
  containerDefinitions: [{ name: 'OneShot', command }],
});

// The probe's launch surface: the preflight simulator answers allowed, the script
// prints the two identities, and the two ECS describes return the stopped task.
// Issue #434: `stderr`, `launcherExitCode` (default 1) and `launcherSignal` are what
// the failing launcher reports on the error `execFile` rejects with.
function probeIo({ exitCode = 0, scriptFailure = false, stdout, stderr = '', launcherExitCode = 1,
  launcherSignal, task = verifyTask(exitCode), definition = verifyDefinition() } = {}) {
  const calls = [];
  const assumeCalls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (command === 'aws' && args[0] === 'iam') {
      return { stdout: JSON.stringify({ EvaluationResults: [{ EvalActionName: 'x', EvalResourceName: '*',
        EvalDecision: 'allowed' }] }) };
    }
    if (command === 'aws' && args[0] === 'ecs' && args[1] === 'describe-tasks') {
      return { stdout: JSON.stringify({ tasks: [task] }) };
    }
    if (command === 'aws' && args[0] === 'ecs' && args[1] === 'describe-task-definition') {
      return { stdout: JSON.stringify({ taskDefinition: definition }) };
    }
    if (command === 'bash') {
      const printed = stdout ?? `Task ARN: ${verifyTaskArn}\nTask definition: ${verifyDefinitionArn}\n`;
      if (scriptFailure) {
        throw Object.assign(new Error('script exited 1'),
          { stdout: printed, stderr, code: launcherExitCode, signal: launcherSignal });
      }
      return { stdout: printed, stderr };
    }
    throw new Error(`unexpected run ${command} ${args.join(' ')}`);
  };
  const assume = async (kind, _env, _purpose, options = {}) => {
    assumeCalls.push([kind, options.sessionMarker]);
    return { AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'y', AWS_SESSION_TOKEN: 'z' };
  };
  return { calls, assumeCalls, run, assume,
    io: () => createRuntimeIo(verifyEnv, { purpose: 'operation', run, assume }) };
}

test('the one-shot probe returns a zero container exit from the measured task', async () => {
  const surface = probeIo({ exitCode: 0 });
  const io = await surface.io();
  const result = await io.oneShotProbe('verify', revision, 'schema-journal');
  assert.equal(result.exitCode, 0);
  assert.equal(result.task.taskArn, verifyTaskArn);
  assert.equal(result.definition.taskDefinitionArn, verifyDefinitionArn);
  // The preflight and the runtime session were used, and the script received the
  // exact action as its fifth argument.
  assert.deepEqual(surface.assumeCalls, [['runtime', 'preflight'], ['runtime', undefined]]);
  const script = surface.calls.find(([command]) => command === 'bash');
  assert.deepEqual(script[1], ['.github/scripts/run-one-shot-task.sh', 'beta', 'verify', imageDigest,
    serviceCommit, 'schema-journal']);
});

test('the one-shot probe returns a non-zero container exit instead of throwing', async () => {
  const surface = probeIo({ exitCode: 3, scriptFailure: true, stderr: 'One-shot task failed with exit code 3\n' });
  const io = await surface.io();
  // run-one-shot-task.sh exits 1 after printing the identity; the container exit
  // code is the probe result the schema gate judges as a named reader refusal (one
  // of the nine exit-coded reasons) or as the `reader-failed` residual when it
  // names no class. Issue #434: the launcher's own failure line is in the step log.
  let result;
  const captured = await captureStreams(async () => {
    result = await io.oneShotProbe('verify', revision, 'schema-journal');
  });
  assert.equal(result.exitCode, 3);
  assert.match(captured.stdout, new RegExp(`Task ARN: ${verifyTaskArn}`));
  assert.match(captured.stderr, /One-shot task failed with exit code 3/);
});

test('the one-shot probe refuses a wrong action, command, image or missing identity', async () => {
  const surface = probeIo();
  const io = await surface.io();
  // A verify role with any other action is forbidden before a launch.
  await assert.rejects(io.oneShotProbe('verify', revision, 'status'), /One-shot role\/action is forbidden/);
  // Another verify command is not the schema-journal read.
  const wrongCommand = probeIo({ definition: verifyDefinition(['node', 'dist/verify.js']) });
  await assert.rejects((await wrongCommand.io()).oneShotProbe('verify', revision, 'schema-journal'),
    /Actual verify command differs from the requested action/);
  // A task running another image is not the revision the gate asked for. (The
  // existing file's `imageDigest` is `sha256:9…`, so the wrong image uses `8`.)
  const wrongImage = probeIo({ task: verifyTask(0, `sha256:${'8'.repeat(64)}`) });
  await assert.rejects((await wrongImage.io()).oneShotProbe('verify', revision, 'schema-journal'),
    /Actual one-shot image\/result differs from the deployed revision/);
  // A launch that prints no unique identity is a launch failure, not a result.
  const noIdentity = probeIo({ stdout: 'no identity here' });
  await assert.rejects((await noIdentity.io()).oneShotProbe('verify', revision, 'schema-journal'),
    /the one-shot launcher exited 0 before any task existed: it registered no task definition/);
});

// Issue #434: a failed launch used to throw `One-shot probe identity missing`
// before writing the launcher's captured streams, so the step log held nothing that
// named the cause. The three observable launch states are the launcher's own
// identity protocol, not its exit status: `run-one-shot-task.sh` exits 1 both when
// no task starts and when the container exits non-zero.
test('a failed probe launch writes the launcher\'s stdout and stderr before it refuses and names the launch class', async () => {
  const refusal = async (surface) => {
    const io = await surface.io();
    let failure;
    const captured = await captureStreams(async () => {
      failure = await io.oneShotProbe('verify', revision, 'schema-journal')
        .then(() => assert.fail('a launch without one unique identity must refuse'), (error) => error);
    });
    return { failure, captured };
  };
  // Class (i): the launcher aborts before it registers a task definition. The
  // fixture's stderr is the 2026-12-08 quoting failure's own message.
  const aborted = probeIo({ stdout: '', stderr: 'bash: line 250: last_rearmed_by: command not found\n',
    scriptFailure: true });
  const first = await refusal(aborted);
  assert.equal(first.failure.message, 'the one-shot launcher exited 1 before any task existed: '
    + 'it registered no task definition, and its own stdout and stderr are in this step log above');
  assert.equal(first.captured.stdout, '');
  // No prefix, label or truncation: the step log holds exactly the captured bytes.
  assert.equal(first.captured.stdout + first.captured.stderr,
    'bash: line 250: last_rearmed_by: command not found\n');
  assert.equal(aborted.calls.some(([command, args]) => command === 'aws' && args[1] === 'describe-tasks'), false,
    'the identity guard fires before any describe-tasks read');
  // Class (ii): a task definition exists, but no task started.
  const defined = probeIo({ stdout: `Task definition: ${verifyDefinitionArn}\n`, scriptFailure: true });
  const second = await refusal(defined);
  assert.equal(second.failure.message, 'the one-shot launcher exited 1 after it registered a task definition '
    + 'but before any task existed: the definition is preserved, and its own stdout and stderr are in this step log above');
  assert.equal(second.captured.stdout, `Task definition: ${verifyDefinitionArn}\n`);
  assert.equal(defined.calls.some(([command, args]) => command === 'aws' && args[1] === 'describe-tasks'), false,
    'no task is described when the launcher never started one');
  // Class (iii): two distinct task ARNs against one task definition.
  const otherTaskArn = `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'b'.repeat(32)}`;
  const ambiguous = probeIo({ stdout: `Task ARN: ${verifyTaskArn}\nTask ARN: ${otherTaskArn}\n`
    + `Task definition: ${verifyDefinitionArn}\n` });
  const third = await refusal(ambiguous);
  assert.equal(third.failure.message, 'the one-shot launcher printed 2 distinct task ARNs and 1 distinct task definition, '
    + 'so no single task identity can be read; its own stdout and stderr are in this step log above');
  assert.equal(ambiguous.calls.some(([command, args]) => command === 'aws' && args[1] === 'describe-tasks'), false,
    'the identity guard fires before any describe-tasks read');
  // B4: the new sentences add no frozen reader phrase and no timeout claim.
  for (const sentence of [first.failure.message, second.failure.message, third.failure.message]) {
    for (const phrase of SCHEMA_READER_REFUSAL_ACTIONS) assert.equal(sentence.includes(phrase), false, phrase);
    assert.equal(/timeout/i.test(sentence), false, sentence);
  }
});

// Issue #434 B5: the gate may make two launches of different images. Each launch
// writes its own captured bytes before that launch's identity is judged, so the
// second refusal still leaves both launches' output in the step log.
test('a second launch that refuses still leaves both launches\' output in the step log', async () => {
  const base = probeIo({ stdout: `Task ARN: ${verifyTaskArn}\nTask definition: ${verifyDefinitionArn}\n` });
  const calls = [];
  let launches = 0;
  const run = async (command, args) => {
    calls.push([command, args]);
    if (command === 'bash') {
      launches += 1;
      if (launches === 2) {
        throw Object.assign(new Error('script exited 1'), {
          stdout: `Task definition: ${verifyDefinitionArn}\n`,
          stderr: 'ECS did not start the task\n', code: 1 });
      }
    }
    return base.run(command, args);
  };
  const io = await createRuntimeIo(verifyEnv, { purpose: 'operation', run, assume: base.assume });
  let failure;
  const captured = await captureStreams(async () => {
    const first = await io.oneShotProbe('verify', revision, 'schema-journal');
    assert.equal(first.exitCode, 0);
    failure = await io.oneShotProbe('verify', revision, 'schema-journal')
      .then(() => assert.fail('the second launch must refuse'), (error) => error);
  });
  assert.equal(failure.message, 'the one-shot launcher exited 1 after it registered a task definition '
    + 'but before any task existed: the definition is preserved, and its own stdout and stderr are in this step log above');
  // The first launch printed both identity lines, the second only the definition.
  assert.equal(captured.stdout.split(`Task ARN: ${verifyTaskArn}`).length - 1, 1);
  assert.equal(captured.stdout.split(`Task definition: ${verifyDefinitionArn}`).length - 1, 2);
  assert.equal(captured.stderr.split('ECS did not start the task').length - 1, 1);
  assert.equal(calls.filter(([command]) => command === 'bash').length, 2, 'exactly two launches');
});

// Issue #434 B1: the refusal states the launcher's observed outcome. A resolved
// run is exit 0; `execFile` reports a kill by signal with a null code and a spawn
// failure with a non-numeric code, so neither may be rendered as an exit.
test('the probe\'s refusal states the launcher\'s exit, signal or missing status', async () => {
  const cases = [
    ['exited 0', { stdout: '' }],
    ['was killed by SIGKILL', { stdout: '', scriptFailure: true, launcherExitCode: null, launcherSignal: 'SIGKILL' }],
    ['reported no exit status', { stdout: '', scriptFailure: true, launcherExitCode: 'ENOENT' }],
  ];
  for (const [status, options] of cases) {
    const surface = probeIo(options);
    const io = await surface.io();
    let failure;
    const captured = await captureStreams(async () => {
      failure = await io.oneShotProbe('verify', revision, 'schema-journal')
        .then(() => assert.fail(`${status}: an empty launch must refuse`), (error) => error);
    });
    assert.equal(failure.message, `the one-shot launcher ${status} before any task existed: `
      + 'it registered no task definition, and its own stdout and stderr are in this step log above', status);
    assert.equal(captured.stdout, '', status);
    assert.equal(captured.stderr, '', status);
  }
});

// Issue #434 B6: the successful launch is a pin. One launcher invocation, one
// emission of each captured stream, the same two ECS reads and the same result.
test('the probe\'s successful launch writes the launcher output once and adds no launch', async () => {
  const surface = probeIo();
  const io = await surface.io();
  let result;
  const captured = await captureStreams(async () => {
    result = await io.oneShotProbe('verify', revision, 'schema-journal');
  });
  assert.equal(surface.calls.filter(([command]) => command === 'bash').length, 1, 'exactly one launch');
  assert.equal(captured.stdout.split(`Task ARN: ${verifyTaskArn}`).length - 1, 1);
  assert.equal(captured.stdout.split(`Task definition: ${verifyDefinitionArn}`).length - 1, 1);
  assert.equal(captured.stderr, '');
  assert.equal(surface.calls.filter(([command, args]) => command === 'aws' && args[0] === 'ecs').length, 2,
    'no AWS read beyond describe-tasks and describe-task-definition');
  assert.equal(result.exitCode, 0);
  assert.equal(result.task.taskArn, verifyTaskArn);
  assert.equal(result.definition.taskDefinitionArn, verifyDefinitionArn);
});

// #243: `migrate` takes the sealed Service artifact identity instead of reading an
// image out of `AnyWearRuntimeStack-beta`, and reads Beta's stacks only to refuse a
// stopped or racing environment. These cases drive the real `runOperation` over an
// injected io, so what they observe is the real precondition order: every refusal
// fires before `io.oneShot`, which is what registers the task.
const baseStack = 'AnyWearPlatformStack-beta';
const migrateEnv = (overrides = {}) => ({
  ...env, INFRA_OPERATION: 'migrate',
  SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit, ...overrides,
});

// The stack surface the operation reads: Platform, Egress, Runtime and the agent
// stack. A `null` entry is the CloudFormation absence error `describeStack`
// translates to `undefined`, which is what a stopped Beta — or a Beta that never
// ran `deploy-agent` — answers. The fake has no `deploy`, so a migration that tried
// to reach a stack mutation fails rather than passing.
function migrateStacksIo({ platform = { StackStatus: 'UPDATE_COMPLETE' },
  egress = { StackStatus: 'UPDATE_COMPLETE' }, runtime = null, agent = null } = {}) {
  const egressStack = 'AnyWearEgressStack-beta';
  const agentStack = 'AnyWearAgentRuntimeStack-beta';
  const stacks = new Map([[baseStack, platform], [egressStack, egress], [runtimeStack, runtime], [agentStack, agent]]);
  const calls = [];
  const oneShots = [];
  const io = {
    async aws(args) {
      calls.push([...args]);
      if (args[0] === 'sts') return { Account: '650880818323' };
      if (args[0] === 'ecr') return { imageDetails: [{ imageDigest, imageTags: [`service-artifacts-${serviceCommit}`] }] };
      if (args[0] === 'cloudformation') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (!stacks.has(name)) throw new Error(`Unexpected stack ${name}`);
        const stack = stacks.get(name);
        if (stack === null) throw stackAbsence(name);
        return { Stacks: [{ StackName: name, ...stack }] };
      }
      throw new Error(`Unexpected AWS call ${args.join(' ')}`);
    },
    async oneShot(role, selected) { oneShots.push([role, selected]); },
  };
  return { calls, oneShots, io };
}

// Both streams, so a step-log assertion can be made about either one.
async function captureStreams(run) {
  const stdout = [];
  const stderr = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = (chunk) => { stdout.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
  try {
    return { value: await run(), stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

test('migrate without a release identity is refused before any AWS call', async () => {
  let created = false;
  await assert.rejects(runOperation({ ...migrateEnv(), SERVICE_ARTIFACT_TAG: '', SERVICE_COMMIT: '' }, {
    createIo: async () => { created = true; return migrateStacksIo().io; },
  }), /^Error: migrate requires the explicit Service release tag$/);
  assert.equal(created, false, 'the refusal precedes the restricted session');
});

test('migrate refuses a non-terminal Platform stack by name', async () => {
  const surface = migrateStacksIo({ platform: { StackStatus: 'UPDATE_IN_PROGRESS' } });
  await assert.rejects(runOperation(migrateEnv(), { createIo: async () => surface.io }),
    /^Error: migrate requires a terminal AnyWearPlatformStack-beta; observed UPDATE_IN_PROGRESS$/);
  assert.equal(surface.oneShots.length, 0, 'the refusal precedes the task registration');
});

test('migrate refuses an absent Egress stack and names Beta start sequence', async () => {
  const surface = migrateStacksIo({ egress: null });
  await assert.rejects(runOperation(migrateEnv(), { createIo: async () => surface.io }),
    /^Error: migrate requires AnyWearEgressStack-beta; Beta is stopped, run its start sequence$/);
  assert.equal(surface.oneShots.length, 0, 'the refusal precedes the task registration');
});

test('migrate refuses a present but non-terminal Egress stack by name', async () => {
  const surface = migrateStacksIo({ egress: { StackStatus: 'ROLLBACK_IN_PROGRESS' } });
  await assert.rejects(runOperation(migrateEnv(), { createIo: async () => surface.io }),
    /^Error: migrate requires a terminal AnyWearEgressStack-beta; observed ROLLBACK_IN_PROGRESS$/);
  assert.equal(surface.oneShots.length, 0, 'the refusal precedes the task registration');
});

test('migrate refuses a present but non-terminal Runtime stack by name', async () => {
  const surface = migrateStacksIo({ runtime: { StackStatus: 'UPDATE_IN_PROGRESS' } });
  await assert.rejects(runOperation(migrateEnv(), { createIo: async () => surface.io }),
    /^Error: migrate requires a terminal AnyWearRuntimeStack-beta; observed UPDATE_IN_PROGRESS$/);
  assert.equal(surface.oneShots.length, 0, 'the refusal precedes the task registration');
});

// Issue #415: the agent stack's lifecycle is nested inside the Runtime stack's, so
// a migration must answer it too: a non-terminal agent stack is a refusal, and an
// absent one is the normal "the agent was never deployed" state.
test('migrate refuses a present but non-terminal agent stack by name', async () => {
  const surface = migrateStacksIo({ agent: { StackStatus: 'UPDATE_IN_PROGRESS' } });
  await assert.rejects(runOperation(migrateEnv(), { createIo: async () => surface.io }),
    /^Error: migrate requires a terminal AnyWearAgentRuntimeStack-beta; observed UPDATE_IN_PROGRESS$/);
  assert.equal(surface.oneShots.length, 0, 'the refusal precedes the task registration');
});

test('migrate proceeds to the one-shot when the Runtime stack is absent', async () => {
  const surface = migrateStacksIo();
  const captured = await captureStreams(() => runOperation(migrateEnv(), { createIo: async () => surface.io }));
  assert.deepEqual(surface.oneShots, [['migrate', { digest: imageDigest, commit: serviceCommit }]]);
  // The absent agent stack is read and admitted, not skipped silently.
  assert.ok(surface.calls.some((call) => call[0] === 'cloudformation' && call.includes('AnyWearAgentRuntimeStack-beta')),
    'the agent stack is read before the task is registered');
  // The step log carries the tag, the Service commit and the resolved digest.
  assert.match(captured.stdout,
    new RegExp(`migrate runs Service release service-artifacts-${serviceCommit}@${serviceCommit} from image ${imageDigest}`));
});

test('migrate runs the release digest and never a value read from a stack', async () => {
  const stackDigest = `sha256:${'7'.repeat(64)}`;
  const stackCommit = 'c'.repeat(40);
  const surface = migrateStacksIo({ runtime: { StackStatus: 'UPDATE_COMPLETE', Parameters: [
    { ParameterKey: 'ServiceImageDigest', ParameterValue: stackDigest },
    { ParameterKey: 'ServiceCommitSha', ParameterValue: stackCommit },
    { ParameterKey: 'VlmConfigArn', ParameterValue: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:test' },
    { ParameterKey: 'CloudFrontPrefixListId', ParameterValue: 'pl-test' }] } });
  await captureStreams(() => runOperation(migrateEnv(), { createIo: async () => surface.io }));
  // The ECR-resolved digest and the dispatched commit, not the deployed pair.
  assert.notEqual(imageDigest, stackDigest);
  assert.deepEqual(surface.oneShots, [['migrate', { digest: imageDigest, commit: serviceCommit }]]);
  // Exactly one ECR read under the release tag, and no stack write.
  assert.deepEqual(surface.calls.filter(call => call[0] === 'ecr'),
    [['ecr', 'describe-images', '--repository-name', 'beta-anywear-service',
      '--image-ids', `imageTag=service-artifacts-${serviceCommit}`]]);
});

// The launch surface `oneShot` uses for `migrate`: the preflight simulator answers
// allowed, the task script prints the two identities, and the ECS describes return
// a stopped task. `failing` reproduces the script exiting non-zero after it printed
// the identity, which is the case that used to lose the task.
const migrateTaskArn = `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'c'.repeat(32)}`;
const migrateDefinitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-migrate:4';
function migrateOneShotSurface({ failing = false } = {}) {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (command === 'aws' && args[0] === 'iam') {
      return { stdout: JSON.stringify({ EvaluationResults: [{ EvalActionName: 'x', EvalResourceName: '*',
        EvalDecision: 'allowed' }] }) };
    }
    if (command === 'bash') {
      const printed = `Task definition: ${migrateDefinitionArn}\nTask ARN: ${migrateTaskArn}\n`;
      if (failing) {
        throw Object.assign(new Error('script exited 1'), { stdout: printed,
          stderr: 'One-shot task failed with exit code 3\n' });
      }
      return { stdout: printed, stderr: '' };
    }
    if (command === 'aws' && args[0] === 'ecs' && args[1] === 'describe-tasks') {
      return { stdout: JSON.stringify({ tasks: [{ taskArn: migrateTaskArn, lastStatus: 'STOPPED',
        taskDefinitionArn: migrateDefinitionArn, containers: [{ name: 'OneShot', exitCode: 0, imageDigest }] }] }) };
    }
    if (command === 'aws' && args[0] === 'ecs' && args[1] === 'describe-task-definition') {
      return { stdout: JSON.stringify({ taskDefinition: { taskDefinitionArn: migrateDefinitionArn,
        containerDefinitions: [{ name: 'OneShot', command: ['node', 'dist/migrate.js'] }] } }) };
    }
    throw new Error(`unexpected run ${command} ${args.join(' ')}`);
  };
  const assume = async () => ({ AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'y', AWS_SESSION_TOKEN: 'z' });
  return { calls, io: () => createRuntimeIo(migrateEnv(), { purpose: 'operation', run, assume }) };
}

test('migrate launches the one-shot with the release digest and commit', async () => {
  const surface = migrateOneShotSurface();
  const io = await surface.io();
  const captured = await captureStreams(() => io.oneShot('migrate', revision));
  // The exact launch surface: the script, the stage, the family, the resolved
  // digest and the dispatched commit.
  const script = surface.calls.find(([command]) => command === 'bash');
  assert.deepEqual(script[1], ['.github/scripts/run-one-shot-task.sh', 'beta', 'migrate', imageDigest,
    serviceCommit, '']);
  // The captured output is written once, not duplicated by the later path.
  assert.equal(captured.stdout.split('Task ARN:').length - 1, 1);
});

test('a failed migrate launch still names the task it started', async () => {
  const surface = migrateOneShotSurface({ failing: true });
  const io = await surface.io();
  const captured = await captureStreams(() => assert.rejects(io.oneShot('migrate', revision),
    /^Error: One-shot execution failed; preserve task resources and inspect redacted run evidence$/));
  // The identity the script printed before it waited reaches the step log.
  assert.equal(captured.stdout.split('Task ARN:').length - 1, 1);
  assert.match(captured.stdout, new RegExp(`Task ARN: ${migrateTaskArn}`));
  assert.match(captured.stdout, new RegExp(`Task definition: ${migrateDefinitionArn}`));
  assert.match(captured.stderr, /One-shot task failed with exit code 3/);
});

// Issue #321: the abandoned-manifest re-arm takes exactly the two values the
// worker's standing-state line reports, refuses a release identity, and dispatches
// one lifecycle one-shot from the image the Runtime stack already reports.
const manifestId = '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
const rearmEnv = (overrides = {}) => ({ ...env, INFRA_OPERATION: 'rearm-object-deletion',
  OBJECT_DELETION_MANIFEST_ID: manifestId, OBJECT_DELETION_EXPECTED_GENERATION: '7', ...overrides });
const rearmPayload = `{"expected_generation":7,"manifest_id":"${manifestId}"}`;
const runtimeParameters = [
  { ParameterKey: 'ServiceImageDigest', ParameterValue: imageDigest },
  { ParameterKey: 'ServiceCommitSha', ParameterValue: serviceCommit },
  { ParameterKey: 'VlmConfigArn', ParameterValue: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:test' },
  { ParameterKey: 'CloudFrontPrefixListId', ParameterValue: 'pl-test' },
];

function rearmSurface({ runtime = { StackStatus: 'UPDATE_COMPLETE', Parameters: runtimeParameters } } = {}) {
  const calls = [];
  const oneShots = [];
  const io = {
    async aws(args) {
      calls.push([...args]);
      if (args[0] === 'sts') return { Account: '650880818323' };
      if (args[0] === 'cloudformation') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === runtimeStack) {
          if (runtime === null) throw stackAbsence(name);
          return { Stacks: [{ StackName: name, ...runtime }] };
        }
        if (name === baseStack) return { Stacks: [{ StackName: name, StackStatus: 'UPDATE_COMPLETE' }] };
      }
      throw new Error(`Unexpected AWS call ${args.join(' ')}`);
    },
    async oneShot(role, revision, action, payload) { oneShots.push([role, revision, action, payload]); },
  };
  return { calls, oneShots, io };
}

test('the re-arm inputs are exactly the two standing-state values and nothing else', () => {
  assert.deepEqual(validateOperationInputs(rearmEnv()).object_deletion_rearm,
    { manifest_id: manifestId, expected_generation: 7 });
  // The UUID is canonicalised so the allow-list, the registration and the Service
  // all see the same bytes.
  assert.equal(validateOperationInputs(rearmEnv({ OBJECT_DELETION_MANIFEST_ID: manifestId.toUpperCase() }))
    .object_deletion_rearm.manifest_id, manifestId);
  // Both inputs are absent on every other operation, and a leftover value there is
  // a refusal rather than an ignored input.
  assert.equal(Object.hasOwn(validateOperationInputs({ ...env, OBJECT_DELETION_MANIFEST_ID: '',
    OBJECT_DELETION_EXPECTED_GENERATION: '' }), 'object_deletion_rearm'), false);
  for (const other of ['admission-status', 'add-testers', 'set-testers']) {
    assert.throws(() => validateOperationInputs({ ...env, INFRA_OPERATION: other, TESTER_EMAILS: '[]',
      OBJECT_DELETION_MANIFEST_ID: manifestId, OBJECT_DELETION_EXPECTED_GENERATION: '7' }),
    /belong only to rearm-object-deletion/, other);
  }
  // The re-arm itself refuses a missing, partial or malformed pair in the
  // credential-free preflight.
  for (const [id, generation] of [['', ''], [manifestId, ''], ['', '7'], ['not-a-uuid', '7'],
    [manifestId, '0'], [manifestId, '-1'], [manifestId, '1.5'], [manifestId, '1e3'], [manifestId, '9007199254740992']]) {
    assert.throws(() => validateOperationInputs(rearmEnv({ OBJECT_DELETION_MANIFEST_ID: id,
      OBJECT_DELETION_EXPECTED_GENERATION: generation })), /OBJECT_DELETION_/, `${id}|${generation}`);
  }
  // Only the four deploy operations take a Service artifact identity: the re-arm
  // refuses one like every other non-release operation.
  assert.throws(() => validateOperationInputs(rearmEnv({ SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`,
    SERVICE_COMMIT: serviceCommit })), /take a Service artifact identity/);
});

test('the re-arm dispatches the exact lifecycle one-shot from the deployed revision', async () => {
  const surface = rearmSurface();
  const captured = await captureStreams(() => runOperation(rearmEnv(), { createIo: async () => surface.io }));
  assert.deepEqual(surface.oneShots, [['lifecycle', { digest: imageDigest, commit: serviceCommit,
    parameters: Object.fromEntries(runtimeParameters.map((row) => [row.ParameterKey, row.ParameterValue])) },
  'rearm-object-deletion', rearmPayload]]);
  assert.equal(JSON.parse(captured.stdout.trim()).dispatched, true);
  assert.equal(JSON.parse(captured.stdout.trim()).manifest_id, manifestId);
  // No stack write and no deploy: four CloudFormation reads (the operation's
  // Base/Runtime proof and the run's closing Base/Runtime read) and nothing else.
  // The fake has no `deploy` or `destroy`, so a mutation would fail rather than
  // pass.
  const stackCalls = surface.calls.filter((call) => call[0] === 'cloudformation');
  assert.equal(stackCalls.length, 4);
  assert.ok(stackCalls.every((call) => call[1] === 'describe-stacks'));
});

test('the re-arm refuses a stopped or non-terminal Beta before the task is registered', async () => {
  for (const [runtime, pattern] of [[null, /requires AnyWearRuntimeStack-beta; start Beta first/],
    [{ StackStatus: 'UPDATE_IN_PROGRESS' }, /requires a terminal AnyWearRuntimeStack-beta/]]) {
    const surface = rearmSurface({ runtime });
    await captureStreams(() => assert.rejects(runOperation(rearmEnv(), { createIo: async () => surface.io }), pattern));
    assert.equal(surface.oneShots.length, 0, 'the refusal precedes the task registration');
  }
});

// Issue #316: the read-only `state` entry. It prints the ECS block through the real
// `runOperation` and adds each service's verdict and counts to the `Beta state:`
// summary line, so an operator reading only the summary still learns whether
// Beta's two services settled.
const stateEnv = (overrides = {}) => ({
  ...env, INFRA_OPERATION: 'state', ENABLE_BETA_MUTATION: 'false',
  GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/runtime.yml@refs/heads/main', ...overrides,
});

function stateSurface() {
  const calls = [];
  const deployments = (purpose, rolloutState = 'COMPLETED') => [{ id: `ecs-svc/${purpose}`, status: 'PRIMARY',
    rolloutState, createdAt: '2026-11-15T14:53:12.000Z', updatedAt: '2026-11-15T14:57:22.051Z',
    runningCount: 1, desiredCount: 1 }];
  return { calls, io: {
    now: () => Date.parse('2026-11-15T15:00:00.000Z'),
    async aws(args) {
      calls.push([...args]);
      if (args[0] === 'sts') return { Account: '650880818323' };
      if (args[0] === 'cloudformation') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === runtimeStack) {
          return { Stacks: [{ StackName: runtimeStack, StackStatus: 'UPDATE_COMPLETE',
            Parameters: [{ ParameterKey: 'BetaApiSizingProfile', ParameterValue: 's1' }] }] };
        }
        return { Stacks: [{ StackName: baseStack, StackStatus: 'UPDATE_COMPLETE' }] };
      }
      if (args[0] === 'ssm') {
        const name = args[args.indexOf('--name') + 1];
        if (name === '/anywear/beta/ecs_cluster_name') return { Parameter: { Name: name, Value: 'beta-anywear' } };
        return { Parameter: { Name: name, Value: '[]' } };
      }
      if (args[0] === 'ecs' && args[1] === 'describe-services') {
        return { services: ['api', 'worker'].map((purpose) => ({ serviceName: `beta-anywear-${purpose}`,
          status: 'ACTIVE', taskDefinition: `arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-${purpose}:7`,
          runningCount: 1, desiredCount: 1,
          deployments: purpose === 'worker' ? deployments(purpose, 'IN_PROGRESS') : deployments(purpose) })) };
      }
      if (args[0] === 'ecs' && args[1] === 'list-tasks') return { taskArns: [] };
      throw new Error(`Unexpected AWS call ${args.join(' ')}`);
    },
  } };
}

async function summaryFile() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'infra-state-summary-'));
  return path.join(directory, 'summary.md');
}

test('state prints the ECS block and adds each service\'s verdict and counts to the summary line', async () => {
  const summary = await summaryFile();
  const surface = stateSurface();
  const captured = await captureStreams(() => runOperation(stateEnv({ GITHUB_STEP_SUMMARY: summary }),
    { createIo: async () => surface.io }));
  const state = JSON.parse(captured.stdout.trim());
  assert.equal(state.ecs.cluster, 'beta-anywear');
  assert.deepEqual(state.ecs.services.map((row) => [row.service_name, row.verdict]),
    [['beta-anywear-api', 'settled'], ['beta-anywear-worker', 'settling']]);
  // The summary line states each verdict and its counts, and the read exits zero:
  // a merely-settling service does not fail `state`.
  const lines = (await readFile(summary, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Beta state: AnyWearPlatformStack-beta=UPDATE_COMPLETE; AnyWearRuntimeStack-beta=UPDATE_COMPLETE;/);
  assert.match(lines[0], /ecs beta-anywear-api=settled 1\/1; beta-anywear-worker=settling 1\/1$/);
  assert.equal(surface.calls.some((args) => args[1] === 'wait'), false, 'state never waits');
});

test('an operation other than deploy-runtime never appends the owed-full line', async () => {
  // `deploy-platform` changes a stack and then fails: it appends only the
  // changed-but-unqualified line, because the owed-`full` line belongs to
  // `deploy-runtime`'s qualification hop.
  const summary = await summaryFile();
  const io = {
    async aws(args) {
      if (args[0] === 'sts') return { Account: '650880818323' };
      if (args[0] === 'ecr') return { imageDetails: [{ imageDigest, imageTags: [`service-artifacts-${serviceCommit}`] }] };
      if (args[0] === 'cloudformation') {
        const name = args[args.indexOf('--stack-name') + 1];
        if (name === runtimeStack) throw stackAbsence(name);
        return { Stacks: [{ StackName: baseStack, StackStatus: 'UPDATE_COMPLETE' }] };
      }
      throw new Error(`Unexpected AWS call ${args.join(' ')}`);
    },
    markChanged(stack) { if (this.bindings) this.bindings.changedStacks.push(stack); },
    async deploy(stack) { this.markChanged(stack); throw new Error('The Base deploy failed'); },
  };
  const captured = await captureStreams(() => assert.rejects(runOperation(
    { ...env, INFRA_OPERATION: 'deploy-platform', GITHUB_STEP_SUMMARY: summary,
      SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit },
    { createIo: async (_environment, bindings) => { io.bindings = bindings; return io; } }), /The Base deploy failed/));
  assert.match(captured.stderr, /already changed AnyWearPlatformStack-beta before failing/);
  const lines = (await readFile(summary, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1, 'only the changed-but-unqualified line');
  assert.equal(lines[0].includes('No qualification was dispatched'), false);
});

// Issue #463: `read-agent-run` is one read-only `run-evidence` probe from the
// sealed agent image. Its input scope, its exit-to-reason mapping, the record it
// prints once and the session it never assumes are pinned here.
const evidenceAgentCommit = 'c'.repeat(40);
const evidenceAgentTag = `agent-artifacts-${evidenceAgentCommit}`;
const evidenceImageDigest = `sha256:${'e'.repeat(64)}`;
const evidenceChatRunId = '146d1706-56d0-438b-8a6a-1225b9c37e1e';
const evidenceEnv = (overrides = {}) => ({ ...env, INFRA_OPERATION: 'read-agent-run',
  AGENT_ARTIFACT_TAG: evidenceAgentTag, AGENT_COMMIT: evidenceAgentCommit, SERVICE_COMMIT: serviceCommit,
  SERVICE_ARTIFACT_TAG: '', CHAT_RUN_ID: evidenceChatRunId, TESTER_EMAILS: '[]',
  DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: '', ...overrides });
const evidenceChildId = '0f1e2d3c-4b5a-4968-8776-655443322110';
const evidenceCursor = Buffer.from(JSON.stringify({ id: evidenceChildId, parent_step_no: 1, slot: 0 }))
  .toString('base64url');
const evidenceTaskArn = `arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/${'d'.repeat(32)}`;
const evidenceDefinitionArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:7';
const runEvidenceEvent = (seq, kind) => ({ child_run_id: null, created_at: '2026-12-10T20:49:02.114Z',
  kind, payload: { type: kind }, seq });
const runEvidenceRecord = (overrides = {}) => ({
  event_counts: { finish: 1, start: 1 },
  event_total: 2,
  events: [runEvidenceEvent(12, 'start'), runEvidenceEvent(15, 'finish')],
  finish: { present: true, seqs: [15] },
  last_seq: 15,
  record_type: 'anywear_agent_run_evidence',
  run: { attempt: 7, error_code: null, execution_token: 4, lease_expires_at: null, lease_owner: null,
    status: 'succeeded', stop_reason: 'completed', terminal: true, updated_at: '2026-12-10T20:49:07.882Z' },
  run_id: evidenceChatRunId,
  schema_version: 1,
  ...overrides,
});
const evidenceTask = () => ({ taskArn: evidenceTaskArn,
  clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear', lastStatus: 'STOPPED',
  taskDefinitionArn: evidenceDefinitionArn });
const evidenceDefinition = () => ({ taskDefinitionArn: evidenceDefinitionArn,
  family: 'beta-anywear-agent-verify',
  containerDefinitions: [{ name: 'OneShot',
    command: ['node', 'dist/agent-verify.js', 'run-evidence', evidenceChatRunId],
    logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': '/anywear/beta/one-shot',
      'awslogs-region': 'ap-east-1', 'awslogs-stream-prefix': 'beta-anywear-agent-verify' } } }] });
// Issue #481: one child-evidence page, in the exact six/eleven-member shape.
const childEvidenceRecord = (overrides = {}) => ({
  children: [{
    adopted_at: null,
    checkpoint_ns: `pending:${evidenceChildId}`,
    error_code: null,
    id: evidenceChildId,
    parent_step_no: 1,
    result: { items: ['linen shirt'] },
    result_truncated: false,
    slot: 0,
    specialist: 'wardrobe_scout',
    status: 'succeeded',
    tool_call_id: 'call-1',
  }],
  next_cursor: null,
  record_type: 'anywear_agent_child_evidence',
  run_id: evidenceChatRunId,
  schema_version: 1,
  truncated: false,
  ...overrides,
});

function evidenceSurface({ exitCode = 0, action = 'run-evidence', cursor, record = runEvidenceRecord() } = {}) {
  const calls = [];
  const probes = [];
  let deploySessionCalls = 0;
  const line = JSON.stringify(record);
  const definition = { ...evidenceDefinition(), containerDefinitions: [{ name: 'OneShot',
    command: ['node', 'dist/agent-verify.js', action, evidenceChatRunId, ...(cursor === undefined ? [] : [cursor])],
    logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': '/anywear/beta/one-shot',
      'awslogs-region': 'ap-east-1', 'awslogs-stream-prefix': 'beta-anywear-agent-verify' } } }] };
  const io = {
    now: () => 0,
    async sleep() {},
    deploySessionCalls: () => deploySessionCalls,
    async aws(args) {
      calls.push([...args]);
      if (args[0] === 'sts') return { Account: '650880818323' };
      if (args[0] === 'ecr') {
        return { imageDetails: [{ imageTags: [evidenceAgentTag], imageDigest: evidenceImageDigest }] };
      }
      if (args[0] === 'cloudformation') {
        const name = args[args.indexOf('--stack-name') + 1];
        return { Stacks: [{ StackName: name, StackStatus: 'UPDATE_COMPLETE' }] };
      }
      if (args[0] === 'logs') {
        const tokenAt = args.indexOf('--next-token');
        if (tokenAt < 0) return { events: [{ message: line }], nextForwardToken: 'forward-1' };
        return { events: [], nextForwardToken: args[tokenAt + 1] };
      }
      throw new Error(`Unexpected AWS call ${args.join(' ')}`);
    },
    async oneShotProbe(role, revision, argument, payload, cursorArgument) {
      probes.push([role, revision, argument, payload, cursorArgument]);
      return { exitCode, task: evidenceTask(), definition };
    },
    async awsAs() { deploySessionCalls += 1; throw new Error('read-agent-run must not use the deploy session'); },
    async deploy() { deploySessionCalls += 1; throw new Error('read-agent-run must not deploy'); },
    async destroy() { deploySessionCalls += 1; throw new Error('read-agent-run must not destroy'); },
  };
  return { calls, probes, io };
}

test.before(async () => {
  // The operation resolves its identity from the travelled `agent-image.json`.
  await mkdir(AGENT_SELECTED_DIRECTORY, { recursive: true });
  await writeFile(path.join(AGENT_SELECTED_DIRECTORY, 'agent-image.json'), JSON.stringify({
    schema_version: 1, record_type: 'anywear_agent_image', repository: 'anywear-agent',
    repository_uri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/anywear-agent',
    tag: evidenceAgentTag, digest: evidenceImageDigest,
    service_contract: { api_commit: 'f'.repeat(40), client_version: 13 },
    service_source: { service_commit: serviceCommit },
  }));
});
test.after(async () => {
  await rm(AGENT_SELECTED_DIRECTORY, { recursive: true, force: true });
});

test('read-agent-run requires CHAT_RUN_ID and refuses it on every other operation', () => {
  const inputs = validateOperationInputs(evidenceEnv());
  assert.equal(inputs.operation, 'read-agent-run');
  assert.equal(inputs.chat_run_id, evidenceChatRunId);
  // The empty action input is the delivered default, and no cursor is carried.
  assert.equal(inputs.read_action, 'run-evidence');
  assert.equal(inputs.chat_run_cursor, undefined);
  assert.deepEqual(inputs.agent_release, { agentArtifactTag: evidenceAgentTag,
    agentCommit: evidenceAgentCommit, serviceCommit });
  // The id is required, and only its canonical lowercase form is admitted.
  for (const value of [undefined, '', 'not-a-uuid', evidenceChatRunId.toUpperCase(), `${evidenceChatRunId} `]) {
    assert.throws(() => validateOperationInputs(evidenceEnv({ CHAT_RUN_ID: value })),
      /read-agent-run requires CHAT_RUN_ID/, String(value));
  }
  // A non-empty id is refused on every other operation, even one whose own inputs
  // are otherwise complete.
  for (const [operation, overrides] of [
    ['deploy-agent', { AGENT_ARTIFACT_TAG: evidenceAgentTag, AGENT_COMMIT: evidenceAgentCommit,
      SERVICE_COMMIT: serviceCommit }],
    ['migrate', { SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit }],
    ['deploy-egress', {}],
  ]) {
    assert.throws(() => validateOperationInputs({ ...env, INFRA_OPERATION: operation, TESTER_EMAILS: '[]',
      CHAT_RUN_ID: evidenceChatRunId, ...overrides }), /chat run id belongs only to read-agent-run/, operation);
  }
  // Issue #481: the action and cursor are shape-checked here, before any
  // credential; the child action carries both and the wire action only the id.
  for (const [overrides, pattern] of [
    [{ READ_ACTION: 'run' }, /Invalid read-agent-run action/],
    [{ CHAT_RUN_CURSOR: evidenceCursor }, /Only the run-children action takes a read-agent-run cursor/],
    [{ READ_ACTION: 'run-evidence', CHAT_RUN_CURSOR: evidenceCursor },
      /Only the run-children action takes a read-agent-run cursor/],
    [{ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: 'has space' },
      /read-agent-run requires CHAT_RUN_CURSOR as an opaque/],
    [{ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: 'x'.repeat(513) },
      /read-agent-run requires CHAT_RUN_CURSOR as an opaque/],
  ]) {
    assert.throws(() => validateOperationInputs(evidenceEnv(overrides)), pattern, JSON.stringify(overrides));
  }
  const paged = validateOperationInputs(evidenceEnv({ READ_ACTION: 'run-children',
    CHAT_RUN_CURSOR: evidenceCursor }));
  assert.equal(paged.read_action, 'run-children');
  assert.equal(paged.chat_run_cursor, evidenceCursor);
  const firstPage = validateOperationInputs(evidenceEnv({ READ_ACTION: 'run-children' }));
  assert.equal(firstPage.read_action, 'run-children');
  assert.equal(firstPage.chat_run_cursor, undefined);
  // Both inputs are refused on every other operation, like the run id.
  for (const [operation, overrides] of [
    ['deploy-agent', { AGENT_ARTIFACT_TAG: evidenceAgentTag, AGENT_COMMIT: evidenceAgentCommit,
      SERVICE_COMMIT: serviceCommit }],
    ['migrate', { SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit }],
    ['deploy-egress', {}],
  ]) {
    for (const stray of [{ READ_ACTION: 'run-evidence' }, { CHAT_RUN_CURSOR: evidenceCursor }]) {
      assert.throws(() => validateOperationInputs({ ...env, INFRA_OPERATION: operation, TESTER_EMAILS: '[]',
        ...stray, ...overrides }), /read action and cursor belong only to read-agent-run/, operation);
    }
  }
  // The sealed agent identity is still required for the operation.
  assert.throws(() => validateOperationInputs(evidenceEnv({ AGENT_ARTIFACT_TAG: '', AGENT_COMMIT: '' })),
    /Invalid agent_artifact_tag/);
});

test('read-agent-run prints the record once and one summary line', async () => {
  const surface = evidenceSurface();
  const captured = await captureStreams(() => runOperation(evidenceEnv(), { createIo: async () => surface.io }));
  assert.deepEqual(surface.probes, [['agent-verify',
    { digest: evidenceImageDigest, commit: evidenceAgentCommit }, 'run-evidence', evidenceChatRunId, undefined]]);
  const recordLines = captured.stdout.split('\n').filter((line) => line.includes('"record_type"'));
  assert.equal(recordLines.length, 1, 'exactly one record line is printed');
  assert.deepEqual(JSON.parse(recordLines[0]), runEvidenceRecord());
  assert.match(captured.stdout, new RegExp(`Run evidence ${evidenceChatRunId}: status=succeeded attempt=7 `
    + 'event_total=2 last_seq=15 finish=present@15'));
  assert.match(captured.stdout, new RegExp(`agent-artifacts ${evidenceAgentTag} -> ${evidenceImageDigest} `
    + `\\(declared ${evidenceImageDigest}\\)`));
  // No deploy session and no stack write: the operation changes nothing.
  assert.equal(surface.io.deploySessionCalls(), 0, 'the operation assumes no deploy session');
  assert.equal(surface.calls.some((args) => args[0] === 'cloudformation' && args[1] === 'update-stack'), false);
  // Two CloudFormation reads only: the run's closing Base/Runtime proof.
  assert.equal(surface.calls.filter((args) => args[0] === 'cloudformation').length, 2);
});

test('read-agent-run run-children prints the child page once and one summary line', async () => {
  const surface = evidenceSurface({ action: 'run-children', cursor: evidenceCursor,
    record: childEvidenceRecord({ next_cursor: evidenceCursor }) });
  const captured = await captureStreams(() => runOperation(evidenceEnv({ READ_ACTION: 'run-children',
    CHAT_RUN_CURSOR: evidenceCursor }), { createIo: async () => surface.io }));
  // The selected action and the dispatched cursor are the probe's own arguments.
  assert.deepEqual(surface.probes, [['agent-verify',
    { digest: evidenceImageDigest, commit: evidenceAgentCommit }, 'run-children', evidenceChatRunId,
    evidenceCursor]]);
  const recordLines = captured.stdout.split('\n').filter((line) => line.includes('"record_type"'));
  assert.equal(recordLines.length, 1, 'exactly one child record line is printed');
  assert.deepEqual(JSON.parse(recordLines[0]), childEvidenceRecord({ next_cursor: evidenceCursor }));
  assert.match(captured.stdout, new RegExp(`Child evidence ${evidenceChatRunId}: children=1 `
    + 'statuses=succeeded=1 truncated=false next_page=yes'));
  // The wire action's summary and record are not printed by the child read.
  assert.equal(captured.stdout.includes('Run evidence'), false);
  // No deploy session and no stack write: the child read changes nothing either.
  assert.equal(surface.io.deploySessionCalls(), 0, 'the operation assumes no deploy session');
  assert.equal(surface.calls.filter((args) => args[0] === 'cloudformation').length, 2);
});

test('a non-zero task exit is its named refusal and prints no record', async () => {
  for (const [exitCode, reason] of [[1, 'reader-failed'], [2, 'reader-arguments-refused'],
    [3, 'run-not-found'], [4, 'page-over-bound'], [5, 'record-over-bound']]) {
    const surface = evidenceSurface({ exitCode });
    const captured = await captureStreams(() => assert.rejects(
      runOperation(evidenceEnv(), { createIo: async () => surface.io }),
      new RegExp(`${reason}: the beta-anywear-agent-verify task exited ${exitCode} for chat run `
        + `${evidenceChatRunId}; nothing was changed`)));
    assert.equal(captured.stdout.includes('"record_type"'), false, `${reason}: no record is printed`);
    assert.equal(captured.stdout.includes('Run evidence'), false, `${reason}: no summary is printed`);
    assert.equal(surface.calls.some((args) => args[0] === 'logs'), false, `${reason}: no stream is read`);
  }
  // Issue #481: the child action has no page-over-bound or record-over-bound row,
  // so exits 4 and 5 there are the residual failed read rather than a claim about
  // the run.
  for (const [exitCode, reason] of [[1, 'reader-failed'], [2, 'reader-arguments-refused'],
    [3, 'run-not-found'], [4, 'reader-failed'], [5, 'reader-failed']]) {
    const surface = evidenceSurface({ exitCode, action: 'run-children', record: childEvidenceRecord() });
    const captured = await captureStreams(() => assert.rejects(
      runOperation(evidenceEnv({ READ_ACTION: 'run-children' }), { createIo: async () => surface.io }),
      new RegExp(`${reason}: the beta-anywear-agent-verify task exited ${exitCode} for chat run `
        + `${evidenceChatRunId}; nothing was changed`)));
    assert.equal(captured.stdout.includes('"record_type"'), false, `${reason} ${exitCode}: no record is printed`);
    assert.equal(surface.calls.some((args) => args[0] === 'logs'), false, `${reason} ${exitCode}: no stream is read`);
  }
});
