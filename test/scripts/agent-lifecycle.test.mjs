import test from 'node:test';
import assert from 'node:assert/strict';
import { stopRuntime, AGENT_STACK } from '../../scripts/lib/runtime-deploy.mjs';
import { deleteOperationStack } from '../../scripts/runtime-operation.mjs';
import { runRestoreRelease } from '../../scripts/lib/restore-release.mjs';

// Issue #415: the three-valued agent-stack lifecycle.
//
// Every lifecycle decision has to answer twice — the agent stack's existence and
// its status — and this file is the truth table the design records:
//
//   * `stop-runtime` deletes the agent stack first (read it, delete it, then delete
//     Runtime) and refuses a non-terminal agent stack without any partial deletion;
//   * `delete-egress` refuses while the agent stack exists;
//   * `restore-release` refuses a non-terminal agent stack and treats a missing one
//     as normal.
//
// Six combinations: three `stop-runtime`, two `delete-egress`, one
// `restore-release` (the missing-agent normal case is covered by the restore
// suite's existing happy path and by `admission-mode-absent.test.mjs`).
const BASE = 'AnyWearPlatformStack-beta';
const RUNTIME = 'AnyWearRuntimeStack-beta';
const EGRESS = 'AnyWearEgressStack-beta';
const absence = (name) => {
  const stderr = `aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${name} does not exist`;
  return Object.assign(new Error(stderr), { stderr });
};

function ioFor({ agent, runtime = 'UPDATE_COMPLETE', base = 'UPDATE_COMPLETE', egress = 'CREATE_COMPLETE' } = {}) {
  const destroyed = [];
  const calls = [];
  const io = {
    async aws(args) {
      calls.push(['runtime', ...args.slice(0, 2)]);
      assert.equal(args[0], 'cloudformation');
      assert.equal(args[1], 'describe-stacks');
      const name = args[args.indexOf('--stack-name') + 1];
      const status = { [BASE]: base, [RUNTIME]: runtime, [EGRESS]: egress }[name] ?? undefined;
      if (runtime === null && name === RUNTIME) throw absence(name);
      if (status === undefined) throw absence(name);
      const stack = { StackName: name, StackStatus: status };
      if (name === BASE) {
        stack.Outputs = [{ OutputKey: 'EcsClusterName', OutputValue: 'beta-anywear' }];
      }
      if (name === EGRESS) {
        stack.Outputs = [{ OutputKey: 'EgressNatEipAllocationId', OutputValue: 'eipalloc-0a5198fb91b876949' }];
      }
      return { Stacks: [stack] };
    },
    async awsAs(session, args) {
      calls.push(['deploy', ...args.slice(0, 2)]);
      assert.equal(session, 'deploy');
      if (agent === undefined) throw absence(AGENT_STACK);
      return { Stacks: [{ StackName: AGENT_STACK, StackStatus: agent }] };
    },
    async destroy(stack) { destroyed.push(stack); },
    async deploy() { throw new Error('a refused lifecycle must deploy nothing'); },
  };
  return { io, destroyed, calls };
}

const env = () => ({ INFRA_OPERATION: 'stop-runtime', INFRA_RETENTION_PROTECTION: 'true' });

test('stop-runtime with no agent stack deletes only the Runtime stack', async () => {
  const { io, destroyed } = ioFor({ agent: undefined });
  assert.equal(await stopRuntime({ io, env: env() }), 'destroyed');
  assert.deepEqual(destroyed, [RUNTIME]);
});

test('stop-runtime with a terminal agent stack deletes it before the Runtime stack', async () => {
  const { io, destroyed } = ioFor({ agent: 'UPDATE_COMPLETE' });
  assert.equal(await stopRuntime({ io, env: env() }), 'destroyed');
  assert.deepEqual(destroyed, [AGENT_STACK, RUNTIME], 'the agent stack is deleted first');
});

test('stop-runtime refuses a non-terminal agent stack and deletes nothing', async () => {
  for (const status of ['UPDATE_IN_PROGRESS', 'CREATE_IN_PROGRESS', 'UPDATE_ROLLBACK_FAILED']) {
    const { io, destroyed } = ioFor({ agent: status });
    await assert.rejects(stopRuntime({ io, env: env() }),
      /requires a terminal AnyWearAgentRuntimeStack-beta; .*nothing was deleted and AnyWearRuntimeStack-beta is untouched/, status);
    assert.deepEqual(destroyed, [], status);
  }
});

test('delete-egress refuses while the agent stack exists and destroys nothing', async () => {
  const { io, destroyed } = ioFor({ agent: 'UPDATE_COMPLETE', runtime: null });
  await assert.rejects(deleteOperationStack(io, 'delete-egress'),
    /delete-egress requires AnyWearAgentRuntimeStack-beta to be absent; stop the environment first/);
  assert.deepEqual(destroyed, []);
});

test('delete-egress deletes Egress when both the agent stack and Runtime are absent', async () => {
  const { io, destroyed } = ioFor({ agent: undefined, runtime: null });
  assert.equal(await deleteOperationStack(io, 'delete-egress'), EGRESS);
  assert.deepEqual(destroyed, [EGRESS]);
});

test('restore-release refuses a non-terminal agent stack before it deploys', async () => {
  const infraSha = '6'.repeat(40);
  const restoreEnv = { GITHUB_SHA: infraSha, GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265',
    GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main',
    GITHUB_RUN_ID: '11', GITHUB_RUN_ATTEMPT: '1', AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1',
    INFRA_RETENTION_PROTECTION: 'true' };
  const { io } = ioFor({ agent: 'UPDATE_IN_PROGRESS' });
  await assert.rejects(runRestoreRelease({ io, infraSha, env: restoreEnv }),
    (error) => /Beta Base restore failed at preconditions/.test(error.message)
      && /Restore requires a terminal AnyWearAgentRuntimeStack-beta when it exists; observed UPDATE_IN_PROGRESS/
        .test(error.cause?.message ?? error.message));
});
