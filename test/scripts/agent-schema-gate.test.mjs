import test from 'node:test';
import assert from 'node:assert/strict';
import { compareAgentSchemaBoundary, runAgentSchemaGate, AGENT_SCHEMA_VERIFY_COMMAND, AGENT_SCHEMA_VERIFY_FAMILY } from '../../scripts/lib/agent-schema-gate.mjs';
import { readAppliedSchemaLog } from '../../scripts/lib/schema-gate.mjs';
import { agentCheckpointer } from '../support/agent-checkpointer.mjs';

// Issue #415: the agent schema admission. The four cases the design names are the
// whole predicate: a missing database or applied-journal table is zero applied and
// admitted, a prefix is admitted, a differing shared index refuses, and a live
// journal longer than the release refuses. Service's
// `checked_entries >= minimum_migration_count` rule is deliberately absent.
const MIGRATIONS = [
  { id: '0000_agent_baseline', idx: 0, created_at: 1000, sha256: 'a'.repeat(64) },
  { id: '0001_agent_chat_tables', idx: 1, created_at: 2000, sha256: 'b'.repeat(64) },
];
const asset = () => ({
  schema_version: 1,
  record_type: 'anywear_agent_schema',
  current_version: 2,
  minimum_version: 1,
  minimum_migration_count: 1,
  journal: {
    version: '7',
    dialect: 'postgresql',
    entries: MIGRATIONS.map((migration) => ({ idx: migration.idx, version: '7', when: migration.created_at,
      tag: migration.id, breakpoints: true })),
  },
  migrations: MIGRATIONS.map((migration) => ({ ...migration })),
  checkpointer: agentCheckpointer(),
});
const applied = (rows, { tablePresent = true, version = null } = {}) => ({
  schema_version: 1,
  record_type: 'anywear_applied_schema',
  applied_schema_version: version,
  journal_table_present: tablePresent,
  applied: rows,
  local_journal_length: 2,
});
const row = (index, overrides = {}) => ({
  id: index + 1,
  hash: MIGRATIONS[index].sha256,
  created_at: MIGRATIONS[index].created_at,
  tag: MIGRATIONS[index].id,
  ...overrides,
});
const reader = { source: 'agent-release', service_sha: 'c'.repeat(40), image_digest: `sha256:${'d'.repeat(64)}` };
const compare = (appliedRecord) => compareAgentSchemaBoundary({
  asset: asset(), applied: appliedRecord, reader, assetSha256: 'e'.repeat(64) });

test('a fresh database is zero applied and admitted', () => {
  // A missing database or a missing applied-journal table is the first deployment's
  // normal state. Service's minimum-migration rule would reject it, which is why it
  // is not copied here.
  const compared = compare(applied([], { tablePresent: false }));
  assert.deepEqual(compared.violations, []);
  assert.equal(compared.boundary.result, 'compatible');
  assert.equal(compared.boundary.applied.journal_length, 0);
  assert.equal(compared.boundary.applied.journal_table_present, false);
  assert.equal(compared.boundary.comparison.checked_entries, 0);
  assert.equal(compared.boundary.comparison.pending_migrations, 2);
  assert.equal(compared.boundary.asset.journal_length, 2);
});

test('an applied journal that is a prefix of the release is admitted', () => {
  const compared = compare(applied([row(0, { id: 1 })], { version: 1 }));
  assert.deepEqual(compared.violations, []);
  assert.equal(compared.boundary.comparison.checked_entries, 1);
  assert.equal(compared.boundary.comparison.pending_migrations, 1);
});

test('a shared index that differs refuses as journal-entry-differs', () => {
  const compared = compare(applied([row(0, { hash: 'f'.repeat(64) })], { version: 1 }));
  assert.equal(compared.boundary, null);
  assert.equal(compared.violations.length, 1);
  assert.equal(compared.violations[0].reason, 'journal-entry-differs');
  assert.match(compared.violations[0].expected, /0000_agent_baseline created_at 1000 sha256 a{64}/);
  assert.match(compared.violations[0].observed, /created_at 1000 hash f{64}/);
  // A differing `created_at` at the same index is the same refusal.
  const timeDiffers = compare(applied([row(0, { created_at: 1001 })], { version: 1 }));
  assert.equal(timeDiffers.violations[0].reason, 'journal-entry-differs');
});

test('a live journal longer than the release refuses as applied-beyond-release', () => {
  const longer = applied([row(0), row(1), { id: 3, hash: 'f'.repeat(64), created_at: 3000, tag: '0002_agent_extra' }],
    { version: 3 });
  const compared = compare(longer);
  assert.equal(compared.boundary, null);
  assert.equal(compared.violations.length, 1);
  assert.equal(compared.violations[0].reason, 'applied-beyond-release');
  assert.match(compared.violations[0].observed, /0002_agent_extra/);
});

test('the agent gate reuses the shared record shape and pins its own family, command and stream', async () => {
  // The applied-journal record is the shared `anywear_applied_schema` one: the
  // agent's reader emits no agent-specific member, and the gate validates it with
  // the shared validator (already exercised by every case above).
  assert.equal(AGENT_SCHEMA_VERIFY_FAMILY, 'beta-anywear-agent-verify');
  assert.deepEqual([...AGENT_SCHEMA_VERIFY_COMMAND], ['node', 'dist/agent-verify.js', 'schema-journal']);
  const task = {
    taskArn: 'arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/0123456789abcdef0123456789abcdef',
    clusterArn: 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear',
    lastStatus: 'STOPPED', taskDefinitionArn: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:3',
  };
  const definition = (family, command) => ({
    family, taskDefinitionArn: task.taskDefinitionArn,
    containerDefinitions: [{ name: 'OneShot', command, logConfiguration: { logDriver: 'awslogs',
      options: { 'awslogs-group': '/anywear/beta/one-shot', 'awslogs-region': 'ap-east-1',
        'awslogs-stream-prefix': family } } }],
  });
  // The exact agent family/command/stream is admitted (the read then asks for one
  // log page; the fake answers with no events, so the bounded scans end as null).
  const observed = await readAppliedSchemaLog({ aws: async () => ({ events: [], nextForwardToken: 'token' }),
    sleep: async () => {} }, task, definition(AGENT_SCHEMA_VERIFY_FAMILY, [...AGENT_SCHEMA_VERIFY_COMMAND]),
  { family: AGENT_SCHEMA_VERIFY_FAMILY, command: AGENT_SCHEMA_VERIFY_COMMAND });
  assert.equal(observed, null);
  // A Service-family definition, a Service command or the wrong stream prefix is
  // refused before any log read.
  for (const [family, command] of [
    ['beta-anywear-verify', [...AGENT_SCHEMA_VERIFY_COMMAND]],
    [AGENT_SCHEMA_VERIFY_FAMILY, ['node', 'dist/verify.js', 'schema-journal']],
  ]) {
    await assert.rejects(readAppliedSchemaLog({ aws: async () => ({ events: [] }) }, task,
      definition(family, command), { family: AGENT_SCHEMA_VERIFY_FAMILY, command: AGENT_SCHEMA_VERIFY_COMMAND }),
    /Exact stopped schema-journal task\/log destination is unproven/);
  }
});

test('the gate refuses an unreadable asset before any AWS call, and a failed reader before the comparison', async () => {
  await assert.rejects(runAgentSchemaGate({ io: {}, release: { agentCommit: 'c'.repeat(40),
    imageDigest: `sha256:${'d'.repeat(64)}` }, loadAsset: async () => { throw new Error('bad asset'); } }),
  (error) => error.reason === 'asset-invalid' && /agent-schema\.json was refused before any AWS call/.test(error.message));
  await assert.rejects(runAgentSchemaGate({
    io: { oneShotProbe: async () => ({ exitCode: 8, task: {
      taskArn: 'arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/0123456789abcdef0123456789abcdef',
      containers: [{ name: 'OneShot', exitCode: 8, imageDigest: `sha256:${'d'.repeat(64)}` }] },
    definition: { taskDefinitionArn: 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:3' } }) },
    release: { agentCommit: 'c'.repeat(40), imageDigest: `sha256:${'d'.repeat(64)}` },
    loadAsset: async () => ({ asset: asset(), sha256: 'e'.repeat(64) }),
  }), (error) => error.reason === 'reader-connection-failed' && /exited 8/.test(error.message));
});
