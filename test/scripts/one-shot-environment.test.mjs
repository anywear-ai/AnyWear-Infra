import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The one-shot task script builds its container environment with a single-quoted
// `jq` program. A single quote anywhere inside that program closes the shell
// string early: the rest of the comment becomes shell code, `bash -n` still
// passes because the file stays syntactically valid, and the script aborts after
// `output()` and before `ecs run-task` — so no `Task ARN:` line reaches the
// schema gate (deploy-runtime run 48040129589).
//
// This test executes the real block under bash with a stubbed `jq` that records
// its argv NUL-separated. It fails when the program is split into words, when any
// word is executed as a command, or when the program carries a single quote.
// `bash -n` cannot see that class of defect; this can.

const repositoryRoot = resolve(import.meta.dirname, '..', '..');
const scriptPath = join(repositoryRoot, '.github', 'scripts', 'run-one-shot-task.sh');
// CI provides `bash`. A Windows checkout can resolve `bash` to WSL, so prefer the
// Git Bash that ships with the checkout tooling when it exists.
const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const bash = process.env.BASH
  ?? (process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash');

const BLOCK_START = 'environment="$(jq -n';
const BLOCK_END = /^\s*end'\)"\s*$/;
// `jq -n`, twenty-one `--arg name value` triples (the two Issue #554 reverse-0041
// attestations were added to the original nineteen), and the program.
const ARG_COUNT = 1 + (21 * 3) + 1;

function environmentBlock() {
  const lines = readFileSync(scriptPath, 'utf8').split('\n');
  assert.equal(lines.filter((line) => line.includes(BLOCK_START)).length, 1,
    'the one-shot script must build exactly one jq environment program');
  const start = lines.findIndex((line) => line.includes(BLOCK_START));
  let end = -1;
  for (let index = start; index < lines.length; index++) {
    if (BLOCK_END.test(lines[index])) { end = index; break; }
  }
  assert.notEqual(end, -1, 'the single-quoted jq environment program must close with `end\')\"`');
  return lines.slice(start, end + 1).join('\n');
}

function harness(block) {
  return `set -euo pipefail
jq() {
  printf '%s\\0' "$@" > "$JQ_ARGS_FILE"
  printf '%s' '[]'
}
stage=beta
AWS_REGION=ap-east-1
database_secret_arn=arn:aws:secretsmanager:ap-east-1:650880818323:secret:db-AbCdEf
database_host=db.example
database_port=5432
database_name=anywear
bucket_name=bucket
vto_queue_url=https://sqs.example/vto
tagging_queue_url=https://sqs.example/tag
vto_dlq_url=https://sqs.example/vtodlq
tagging_dlq_url=https://sqs.example/tagd
service_commit=0123456789abcdef0123456789abcdef01234567
image_digest=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
verify_api_url="\${VERIFY_API_URL:-}"
role="$ROLE"
agent_db_secret_arn=arn:aws:secretsmanager:ap-east-1:650880818323:secret:agent-AbCdEf
master_secret_arn=arn:aws:secretsmanager:ap-east-1:650880818323:secret:master-AbCdEf
GITHUB_ACTOR=actor
GITHUB_RUN_ID=123
${block}
printf 'ENVIRONMENT=%s\\n' "$environment"
`;
}

for (const role of ['verify', 'agent-bootstrap']) {
  test(`the one-shot environment program expands cleanly for role=${role}`, () => {
    const block = environmentBlock();

    const directory = mkdtempSync(join(tmpdir(), 'one-shot-environment-'));
    try {
      const harnessPath = join(directory, 'harness.sh');
      writeFileSync(harnessPath, harness(block));
      const argsFile = join(directory, `args-${role}.bin`);
      const result = spawnSync(bash, [harnessPath], {
        encoding: 'utf8',
        env: { ...process.env, ROLE: role, JQ_ARGS_FILE: argsFile },
      });
      assert.equal(result.status, 0,
        `${role}: bash exited ${result.status}; stderr: ${(result.stderr ?? '').trim()}`);
      assert.equal(result.stderr, '',
        `${role}: the block executed text out of the jq program: ${(result.stderr ?? '').trim()}`);
      assert.equal(result.stdout.trim(), 'ENVIRONMENT=[]');

      const raw = readFileSync(argsFile, 'utf8');
      const args = raw.split('\0');
      if (args[args.length - 1] === '') args.pop();
      assert.equal(args.length, ARG_COUNT,
        `${role}: the jq invocation lost or gained arguments; got ${args.length}`);
      assert.equal(args[0], '-n');
      assert.equal(args.filter((argument) => argument === '--arg').length, 21);

      const program = args[args.length - 1];
      assert.match(program, /^if \(\$role \| startswith\("agent-"\)\) then/);
      assert.match(program, /end\s*$/);
      assert.ok(program.includes('# #321:'), `${role}: the re-arm comment is missing`);
      assert.ok(!program.includes("'"), `${role}: the program carries a single quote`);
      // The program is one shell single-quoted string: the opening and closing
      // delimiters are the only quote characters in the block.
      assert.equal((block.match(/'/g) ?? []).length, 2,
        'no single quote may appear inside the single-quoted jq program');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('the environment program carries the two reverse-0041 attestations only for the migrate reverse action', () => {
  const block = environmentBlock();
  const directory = mkdtempSync(join(tmpdir(), 'one-shot-environment-'));
  try {
    const harnessPath = join(directory, 'harness.sh');
    writeFileSync(harnessPath, harness(block));
    for (const [label, action, attestations] of [
      ['ordinary migrate', '', {}],
      ['reverse-0041', 'reverse-0041', {
        REVERSE_0041_SNAPSHOT_IDENTIFIER: 'anywear-schema35-baseline-1',
        REVERSE_0041_MAINTENANCE_WINDOW_ID: 'anywear-554-maintenance-1' }],
    ]) {
      const argsFile = join(directory, `args-${action || 'migrate'}.bin`);
      const result = spawnSync(bash, [harnessPath], {
        encoding: 'utf8',
        env: { ...process.env, ROLE: 'migrate', JQ_ARGS_FILE: argsFile,
          VERIFY_API_URL: action, ...attestations },
      });
      assert.equal(result.status, 0, `${label}: ${(result.stderr ?? '').trim()}`);
      const raw = readFileSync(argsFile, 'utf8');
      const args = raw.split('\0');
      if (args[args.length - 1] === '') args.pop();
      assert.equal(args.length, ARG_COUNT, label);
      const program = args[args.length - 1];
      assert.match(program, /\$role == "migrate" and \$api == "reverse-0041"/, label);
      assert.match(program, /REVERSE_0041_MAINTENANCE_WINDOW_ID/, label);
      assert.match(program, /REVERSE_0041_SNAPSHOT_IDENTIFIER/, label);
      assert.equal(args.includes('reverse-0041'), action === 'reverse-0041', label);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
