import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

// The `deploy-agent` schema-boundary gate runs one read-only `agent-verify
// schema-journal` task. Execute the real launcher with a stub `node` (the
// operation check) and a stub `aws` (CloudFormation outputs, registration and the
// stopped-task read), so the recorded task definition is the script's own. The
// admission refusals run before those stubs are needed.
const repositoryRoot = resolve(import.meta.dirname, '..', '..');
const scriptPath = join(repositoryRoot, '.github', 'scripts', 'run-one-shot-task.sh');
// CI provides `bash`. A Windows checkout can resolve `bash` to WSL, so prefer the
// Git Bash that ships with the checkout tooling when it exists.
const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const bash = process.env.BASH
  ?? (process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash');
// The vector assertion needs the real `jq` the launcher uses. Ubuntu CI ships it;
// the refusal test below does not reach `jq`.
const jqAvailable = spawnSync(bash, ['-c', 'command -v jq'], { encoding: 'utf8' }).status === 0;
const LAUNCHER_DIGEST = `sha256:${'a'.repeat(64)}`;
const LAUNCHER_COMMIT = 'b'.repeat(40);
const LAUNCHER_TASK_ID = 'c'.repeat(32);
const STACK_OUTPUTS = {
  ServiceRepositoryUri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/beta-anywear-service',
  EcsClusterName: 'beta-anywear',
  PrivateSubnetIds: 'subnet-1,subnet-2',
  OneShotSecurityGroupId: 'sg-oneshot',
  OneShotExecutionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
  OneShotLogGroupName: '/anywear/beta/one-shot',
  DatabaseSecretArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:db',
  DatabaseHost: 'db.example',
  DatabasePort: '5432',
  DatabaseName: 'anywear',
  WardrobeBucketName: 'bucket',
  VtoQueueUrl: 'https://sqs.example/vto',
  AutoTaggingQueueUrl: 'https://sqs.example/tag',
  AgentRepositoryUri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/anywear-agent',
  AgentSecurityGroupId: 'sg-agent',
  AgentExecutionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-agent-oneshot-execution',
  AgentDatabaseSecretArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:agent-db',
  AgentVerifyTaskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-agent-verify-task',
};

function launcherSurface() {
  const directory = mkdtempSync(join(tmpdir(), 'agent-verify-one-shot-'));
  const recordedInput = join(directory, 'task-definition.json');
  // The stack outputs travel in a file, not an environment value: MSYS rewrites
  // POSIX-looking strings that cross the Windows environment boundary, and a log
  // group name (`/anywear/beta/one-shot`) is one.
  const stackOutputsFile = join(directory, 'stack-outputs.json');
  writeFileSync(stackOutputsFile, JSON.stringify(
    Object.entries(STACK_OUTPUTS).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }))));
  // The operation check is a stub: this test asserts the launcher's own vector,
  // not the credential-free preflight that a separate test owns. Both stubs must be
  // executable by name: a Windows checkout ignores the mode bit, and a Linux runner
  // skips a non-executable file on PATH.
  writeFileSync(join(directory, 'node'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(directory, 'aws'), `#!/bin/bash
set -euo pipefail
case "$1 $2" in
  "cloudformation describe-stacks")
    cat "$STACK_OUTPUTS_FILE"
    ;;
  "ecs register-task-definition")
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--cli-input-json" ]]; then printf '%s' "$2" > "$RECORDED_INPUT"; fi
      shift
    done
    printf 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:7'
    ;;
  "ecs run-task")
    printf 'arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/%s' "$TASK_ID"
    ;;
  "ecs wait")
    exit 0
    ;;
  "ecs describe-tasks")
    printf '{"tasks":[{"containers":[{"name":"OneShot","exitCode":0}],"stoppedReason":"Essential container in task exited"}]}'
    ;;
  "ecs deregister-task-definition")
    printf 'INACTIVE'
    ;;
  *)
    echo "unexpected aws call: $*" >&2
    exit 1
    ;;
esac
`, { mode: 0o755 });
  return { directory, recordedInput, stackOutputsFile };
}

function launch(surface, extraArguments) {
  return spawnSync(bash, [scriptPath, 'beta', 'agent-verify', LAUNCHER_DIGEST, LAUNCHER_COMMIT,
    ...extraArguments], {
    encoding: 'utf8',
    env: { ...process.env,
      PATH: `${surface.directory}${delimiter}${process.env.PATH}`,
      AWS_REGION: 'ap-east-1', GITHUB_RUN_ID: '12345',
      STACK_OUTPUTS_FILE: surface.stackOutputsFile, TASK_ID: LAUNCHER_TASK_ID,
      RECORDED_INPUT: surface.recordedInput },
  });
}

test('the launcher registers only the deploy-agent schema-journal probe', {
  skip: jqAvailable ? false : 'jq is not installed on this host; CI (ubuntu-latest) ships the jq the launcher uses',
}, () => {
  const surface = launcherSurface();
  try {
    const result = launch(surface, ['schema-journal']);
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(readFileSync(surface.recordedInput, 'utf8'));
    assert.equal(observed.family, 'beta-anywear-agent-verify');
    assert.equal(observed.taskRoleArn, 'arn:aws:iam::650880818323:role/beta-anywear-agent-verify-task');
    assert.equal(observed.executionRoleArn, 'arn:aws:iam::650880818323:role/beta-anywear-agent-oneshot-execution');
    assert.deepEqual(observed.containerDefinitions[0].command,
      ['node', 'dist/agent-verify.js', 'schema-journal']);
    // The schema probe's environment stays exactly the four agent values.
    assert.deepEqual(observed.containerDefinitions[0].environment, [
      { name: 'STAGE', value: 'beta' },
      { name: 'AWS_REGION', value: 'ap-east-1' },
      { name: 'AGENT_COMMIT_SHA', value: LAUNCHER_COMMIT },
      { name: 'AGENT_DB_SECRET_ARN', value: STACK_OUTPUTS.AgentDatabaseSecretArn },
    ]);
  } finally {
    rmSync(surface.directory, { recursive: true, force: true });
  }
});

test('the launcher refuses a non-schema action, a payload or an extra argument before any task', () => {
  const surface = launcherSurface();
  try {
    for (const [label, extraArguments] of [
      ['a missing action', []],
      ['an unadmitted action', ['status']],
      ['an empty action', ['']],
      ['a schema-journal payload', ['schema-journal', LAUNCHER_COMMIT]],
      ['an extra argument', ['schema-journal', 'opaque-cursor']],
      ['two extra arguments', ['schema-journal', 'opaque-cursor', 'second']],
    ]) {
      const result = launch(surface, extraArguments);
      assert.equal(result.status, 2, `${label}: ${(result.stderr ?? '').trim()}`);
      assert.equal(existsSync(surface.recordedInput), false, `${label}: nothing may be registered`);
    }
  } finally {
    rmSync(surface.directory, { recursive: true, force: true });
  }
});
