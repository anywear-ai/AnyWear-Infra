import test from 'node:test';
import assert from 'node:assert/strict';
import { workflowOperations, operationFamilies, operationBoundary, operationRoles, families, assertOneShotAllowed,
  assertDeployAllowed, assertAwsAllowed, sessionPolicy, assertProtectedExecutor, reads, readOperations, operationReads,
  stateReads, verifyActions, lifecycleActions, agentVerifyActions, closedReadSets } from '../../scripts/lib/operation-boundaries.mjs';
import { REARM_COMMAND } from '../../scripts/lib/object-deletion-rearm.mjs';
import { SIMULATE_ACTIONS } from '../../scripts/lib/authorization-preflight.mjs';
import { apiOriginUpdateArguments } from '../../scripts/lib/runtime-deploy.mjs';
import { CLIENT_DIST_DIRECTORY, clientInvalidationArguments, clientSyncArguments } from '../../scripts/lib/client-interface.mjs';
import { changedStackNames } from '../../scripts/lib/operation-stacks.mjs';

const infraSha = '5'.repeat(40);
// Issue #266: the fabricated runs keep the old `git-malu` full name on purpose.
// The guard identifies the repository by its immutable numeric id and compares
// the workflow ref against the run's own full name, so the same assertions hold
// before and after the transfer.
const env = (operation, overrides = {}) => {
  const workflow = operation === 'state' ? 'runtime' : 'mutate';
  return { GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: infraSha,
    GITHUB_RUN_ID: '11', GITHUB_RUN_ATTEMPT: '1', AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1',
    GITHUB_WORKFLOW_REF: `git-malu/AnyWear-Infra/.github/workflows/${workflow}.yml@refs/heads/main`,
    INFRA_OPERATION: operation, TESTER_EMAILS: '[]', ...overrides };
};

test('the workflow map and family derivation cover every operation', () => {
  assert.deepEqual(Object.keys(workflowOperations).sort(), ['.github/workflows/mutate.yml', '.github/workflows/runtime.yml']);
  assert.deepEqual(workflowOperations['.github/workflows/runtime.yml'], ['state']);
  // #213: the correct post-retirement count is 12, not the 11 the issue text says;
  // `deploy-billing` remains. #321 adds the re-arm, #344 the Client publication,
  // #415 `deploy-agent` and #463 `read-agent-run`, so the mutate menu is sixteen
  // operations.
  assert.deepEqual(workflowOperations['.github/workflows/mutate.yml'], ['deploy-foundation', 'deploy-billing', 'deploy-platform',
    'deploy-egress', 'delete-egress', 'deploy-runtime', 'stop-runtime', 'deploy-agent', 'restore-release', 'migrate',
    'admission-status', 'add-testers', 'set-testers', 'rearm-object-deletion', 'publish-client', 'read-agent-run']);
  assert.equal(workflowOperations['.github/workflows/mutate.yml'].length, 16);
  assert.ok(!workflowOperations['.github/workflows/mutate.yml'].includes('deploy-workload'));
  for (const operation of Object.values(workflowOperations).flat()) {
    const boundary = operationBoundary(env(operation));
    assert.ok(boundary.family, `family required for ${operation}`);
    assert.equal(boundary.readOnly, operation === 'state');
    assert.ok(operationRoles[operation], `role allow-list required for ${operation}`);
  }
  // Issue #166 adds the disposable Egress operations to the same deploy family.
  for (const operation of ['deploy-egress', 'delete-egress']) assert.equal(operationFamilies[operation], 'beta-deploy');
  // #207 retired `observe` with the record it produced; it is no longer a
  // dispatch of any workflow. #213 retired the admission open/close operations.
  assert.throws(() => operationBoundary(env('observe', { GITHUB_WORKFLOW_REF:
    'git-malu/AnyWear-Infra/.github/workflows/runtime.yml@refs/heads/main' })), /forbidden for this workflow family/);
  assert.throws(() => operationBoundary(env('deploy-workload')), /forbidden for this workflow family/);
  for (const retired of [['open', 'admission'], ['close', 'admission']]) {
    assert.equal(operationFamilies[retired.join('-')], undefined, `${retired.join('-')} has no family`);
    assert.throws(() => operationBoundary(env(retired.join('-'))), /forbidden for this workflow family/);
  }
  assert.throws(() => operationBoundary(env('state', { GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main' })));
});

test('one-shot roles are exactly the release-slice drivers that remain', () => {
  assert.deepEqual(operationRoles['deploy-egress'], []);
  assert.deepEqual(operationRoles['deploy-platform'], []);
  assert.deepEqual(operationRoles['restore-release'], []);
  assert.deepEqual(operationRoles.migrate, ['migrate']);
  // #213: the tester allowlist surface keeps the lifecycle family for `status` and
  // `set-testers` only.
  assert.deepEqual(operationRoles['admission-status'], ['lifecycle']);
  assert.deepEqual(operationRoles['set-testers'], ['lifecycle']);
  // Issue #194: `deploy-runtime` gains the existing `verify` family for the
  // pre-mutation schema-journal read; no other operation gains one. Issue #421
  // records the `migrate` family as well, but `operationOneShotFamilies` narrows it
  // to `delivery_trigger=deploy`, so an unset trigger still yields `verify` alone.
  assert.deepEqual(operationRoles['deploy-runtime'], ['verify', 'migrate']);
  assert.deepEqual(families(env('deploy-runtime'), 'operation'), ['verify']);
  assert.deepEqual(families(env('deploy-runtime', { DELIVERY_TRIGGER: 'deploy' }), 'operation'),
    ['verify', 'migrate']);
  assert.deepEqual(verifyActions('deploy-runtime'), ['schema-journal']);
  assert.deepEqual(verifyActions('deploy-platform'), []);
  assert.deepEqual(families(env('deploy-platform'), 'qualification'), []);
  assert.deepEqual(families(env('migrate'), 'operation'), ['migrate']);
  assert.deepEqual(families(env('state'), 'operation'), []);
  assert.throws(() => families(env('state'), 'qualification'), /Read-only observation cannot qualify/);
});

test('one-shot guards admit only the reviewed role/action pairs', () => {
  assertOneShotAllowed(env('migrate'), 'migrate');
  assertOneShotAllowed(env('admission-status'), 'lifecycle', 'status');
  assertOneShotAllowed(env('add-testers', { TESTER_EMAILS: '["e@example.com"]' }), 'lifecycle', 'status');
  // Issue #194: the verify family's only action is the read-only schema-journal
  // read, and it takes no payload.
  assertOneShotAllowed(env('deploy-runtime'), 'verify', 'schema-journal');
  assert.throws(() => assertOneShotAllowed(env('deploy-runtime'), 'verify'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-runtime'), 'verify', 'status'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-runtime'), 'verify', 'schema-journal', '{}'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-platform'), 'verify', 'schema-journal'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-platform'), 'lifecycle', 'status'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('migrate'), 'verify'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('migrate'), 'artifact-verify'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('migrate'), 'lifecycle', 'status'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('add-testers'), 'lifecycle', 'supply'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('add-testers'), 'lifecycle', 'set-testers', '["b@example.com","a@example.com"]'), /canonical/);
  assertOneShotAllowed(env('set-testers', { TESTER_EMAILS: '["e@example.com"]' }), 'lifecycle', 'set-testers', '["e@example.com"]');
  // #213 removed the mode actions: the surviving lifecycle entry lists status and
  // set-testers only, so the retired suspend/resume actions are refused.
  for (const action of [['sus', 'pend'].join(''), ['re', 'sume'].join('')]) {
    assert.throws(() => assertOneShotAllowed(env('set-testers'), 'lifecycle', action), /forbidden/, action);
  }
  assert.throws(() => assertOneShotAllowed(env('admission-status'), 'lifecycle', 'set-testers', '[]'), /forbidden/);
});

// Issue #321: the abandoned-manifest re-arm is one operator repair on the existing
// lifecycle task role. Its operation family, role allow-list, single lifecycle
// action, exact composed payload and exact registration command are pinned here;
// every other operation refuses the action, the payload and the command.
test('the re-arm operation is admitted only as one fenced lifecycle one-shot', () => {
  // The re-arm has `migrate`'s shape (one-shot runtime data operation from the
  // immutable release image under an existing task role), so it reuses the schema
  // family rather than introducing a fifth operation family.
  assert.equal(operationFamilies['rearm-object-deletion'], 'beta-schema');
  assert.equal(operationFamilies['rearm-object-deletion'], operationFamilies.migrate);
  // Issue #463: the one-run diagnostic declares its own reviewed family beside the
  // five that already existed; the family is a declaration, not an inherited label.
  assert.deepEqual([...new Set(Object.values(operationFamilies))].sort(),
    ['beta-admission', 'beta-deploy', 'beta-evidence', 'beta-observe', 'beta-publish', 'beta-schema']);
  assert.deepEqual(operationRoles['rearm-object-deletion'], ['lifecycle']);
  assert.deepEqual(families(env('rearm-object-deletion'), 'operation'), ['lifecycle']);
  assert.deepEqual(lifecycleActions('rearm-object-deletion'), ['rearm-object-deletion']);
  for (const other of ['deploy-platform', 'deploy-runtime', 'migrate', 'admission-status', 'add-testers', 'set-testers']) {
    assert.equal(lifecycleActions(other).includes('rearm-object-deletion'), false, other);
  }
  const manifestId = '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
  const rearmEnv = (overrides = {}) => env('rearm-object-deletion', {
    OBJECT_DELETION_MANIFEST_ID: manifestId, OBJECT_DELETION_EXPECTED_GENERATION: '7', ...overrides });
  const payload = `{"expected_generation":7,"manifest_id":"${manifestId}"}`;
  assertOneShotAllowed(rearmEnv(), 'lifecycle', 'rearm-object-deletion', payload);
  // The action belongs only to the re-arm operation.
  for (const other of ['deploy-platform', 'migrate', 'admission-status', 'add-testers', 'set-testers']) {
    assert.throws(() => assertOneShotAllowed(env(other, { OBJECT_DELETION_MANIFEST_ID: manifestId,
      OBJECT_DELETION_EXPECTED_GENERATION: '7' }), 'lifecycle', 'rearm-object-deletion', payload), /forbidden/, other);
  }
  // The exact composed argument is the only accepted payload: a different
  // generation, a different manifest, an extra field or a second payload fails.
  for (const wrong of [`{"expected_generation":8,"manifest_id":"${manifestId}"}`,
    `{"expected_generation":7,"manifest_id":"${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}"}`,
    `{"expected_generation":7,"manifest_id":"${manifestId}","extra":true}`,
    `${payload}${payload}`, '[]']) {
    assert.throws(() => assertOneShotAllowed(rearmEnv(), 'lifecycle', 'rearm-object-deletion', wrong),
      /exact composed manifest\/generation payload/, wrong);
  }
  // A missing input pair is refused rather than composed into a command.
  assert.throws(() => assertOneShotAllowed(env('rearm-object-deletion'), 'lifecycle', 'rearm-object-deletion', payload),
    /requires OBJECT_DELETION_MANIFEST_ID/);
  // The registration allow-list admits the exact command and nothing else: the
  // beta-lifecycle entry point, a reordered or extra argument, a second payload
  // and a changed generation are all refused.
  const registration = (command) => ({
    family: 'beta-anywear-lifecycle',
    taskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-lifecycle-task',
    executionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
    containerDefinitions: [{ name: 'OneShot', command }],
  });
  const register = (operationEnv, command) => assertAwsAllowed(operationEnv,
    ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(registration(command))]);
  assert.doesNotThrow(() => register(rearmEnv(), ['node', REARM_COMMAND, payload]));
  for (const command of [['node', REARM_COMMAND], ['node', REARM_COMMAND, payload, payload],
    ['node', REARM_COMMAND, `{"expected_generation":8,"manifest_id":"${manifestId}"}`],
    ['node', 'dist/ops/beta-lifecycle.js', 'rearm-object-deletion', payload],
    [REARM_COMMAND, 'node', payload], ['node', REARM_COMMAND, payload, '--extra']]) {
    assert.throws(() => register(rearmEnv(), command), /forbidden/, command.join(' '));
  }
  // A registration under another operation's boundary is refused even when the
  // command is the re-arm's exact command.
  for (const other of ['deploy-platform', 'admission-status', 'set-testers']) {
    assert.throws(() => register(env(other), ['node', REARM_COMMAND, payload]), /forbidden/, other);
  }
});

// Issue #463: the agent verify family admits the deploy gate's `schema-journal`
// probe and `read-agent-run`'s two reads. Issue #481 adds the second read action,
// its optional opaque cursor and its two registered vectors. The adversarial
// matrix is pinned here so an unadmitted action, a widened payload or cursor, a
// reordered vector or the other operation's command cannot pass.
test('read-agent-run is admitted only as the run-evidence and run-children agent-verify one-shot', () => {
  const chatRunId = '146d1706-56d0-438b-8a6a-1225b9c37e1e';
  const otherRunId = '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
  const cursor = Buffer.from(JSON.stringify({ id: chatRunId, parent_step_no: 1, slot: 0 })).toString('base64url');
  const evidenceEnv = (overrides = {}) => env('read-agent-run', { CHAT_RUN_ID: chatRunId, ...overrides });
  // The family, the role list and the two actions belong to exactly one operation
  // each; `beta-evidence` is the reviewed family declaration.
  assert.equal(operationFamilies['read-agent-run'], 'beta-evidence');
  assert.deepEqual([...new Set(Object.values(operationFamilies))].sort(),
    ['beta-admission', 'beta-deploy', 'beta-evidence', 'beta-observe', 'beta-publish', 'beta-schema']);
  assert.deepEqual(operationRoles['read-agent-run'], ['agent-verify']);
  assert.deepEqual(families(evidenceEnv(), 'operation'), ['agent-verify']);
  assert.deepEqual(agentVerifyActions('deploy-agent'), ['schema-journal']);
  assert.deepEqual(agentVerifyActions('read-agent-run'), ['run-evidence', 'run-children']);
  for (const operation of ['migrate', 'deploy-runtime', 'deploy-platform', 'publish-client', 'state']) {
    assert.deepEqual(agentVerifyActions(operation), [], operation);
  }
  // `run-evidence` is admitted only with the exact dispatched run id.
  assertOneShotAllowed(evidenceEnv(), 'agent-verify', 'run-evidence', chatRunId);
  for (const payload of [undefined, '', otherRunId, chatRunId.toUpperCase(), `${chatRunId} `, 1]) {
    assert.throws(() => assertOneShotAllowed(evidenceEnv(), 'agent-verify', 'run-evidence', payload),
      /forbidden/, String(payload));
  }
  // `run-children` needs the same run id, and the cursor only exists for it: a
  // cursor on the wire action, an action that disagrees with the dispatch, a
  // malformed or oversized cursor and a cursor with no run id are all refusals.
  assertOneShotAllowed(evidenceEnv({ READ_ACTION: 'run-children' }), 'agent-verify', 'run-children', chatRunId);
  assertOneShotAllowed(evidenceEnv({ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: cursor }),
    'agent-verify', 'run-children', chatRunId);
  assert.throws(() => assertOneShotAllowed(evidenceEnv({ READ_ACTION: 'run-children' }),
    'agent-verify', 'run-evidence', chatRunId), /forbidden/);
  assert.throws(() => assertOneShotAllowed(evidenceEnv(), 'agent-verify', 'run-children', chatRunId), /forbidden/);
  for (const payload of [undefined, '', otherRunId, 1]) {
    assert.throws(() => assertOneShotAllowed(evidenceEnv({ READ_ACTION: 'run-children' }),
      'agent-verify', 'run-children', payload), /forbidden/, String(payload));
  }
  assert.throws(() => assertOneShotAllowed(evidenceEnv({ CHAT_RUN_CURSOR: cursor }),
    'agent-verify', 'run-evidence', chatRunId), /Only the run-children action takes a read-agent-run cursor/);
  for (const value of ['has space', 'has/slash', 'x'.repeat(513)]) {
    assert.throws(() => assertOneShotAllowed(evidenceEnv({ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: value }),
      'agent-verify', 'run-children', chatRunId), /CHAT_RUN_CURSOR as an opaque/, value);
  }
  assert.throws(() => assertOneShotAllowed(env('read-agent-run', { READ_ACTION: 'run-children',
    CHAT_RUN_CURSOR: cursor }), 'agent-verify', 'run-children', chatRunId),
  /read-agent-run requires CHAT_RUN_ID/);
  // Each operation refuses the other's action, and a payload is refused for
  // `schema-journal` in both directions.
  assertOneShotAllowed(env('deploy-agent'), 'agent-verify', 'schema-journal');
  assert.throws(() => assertOneShotAllowed(env('deploy-agent'), 'agent-verify', 'schema-journal', chatRunId), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-agent'), 'agent-verify', 'run-evidence', chatRunId), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-agent'), 'agent-verify', 'run-children', chatRunId), /forbidden/);
  // The read inputs belong to `read-agent-run` alone, so the gate's own probe
  // refuses a stray action or cursor instead of silently ignoring it.
  assert.throws(() => assertOneShotAllowed(env('deploy-agent', { READ_ACTION: 'run-evidence' }),
    'agent-verify', 'schema-journal'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('deploy-agent', { CHAT_RUN_CURSOR: cursor }),
    'agent-verify', 'schema-journal'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(env('migrate', { READ_ACTION: 'run-evidence' }), 'migrate'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(evidenceEnv(), 'agent-verify', 'schema-journal'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(evidenceEnv(), 'agent-verify', 'schema-journal', chatRunId), /forbidden/);
  assert.throws(() => assertOneShotAllowed(evidenceEnv(), 'agent-verify', 'run-evidence'), /forbidden/);
  // A dispatch with no run id cannot compose the payload at all.
  assert.throws(() => assertOneShotAllowed(env('read-agent-run'), 'agent-verify', 'run-evidence', chatRunId),
    /read-agent-run requires CHAT_RUN_ID/);
  // The family belongs only to the two agent operations.
  for (const operation of ['deploy-platform', 'deploy-runtime', 'migrate', 'publish-client', 'add-testers',
    'rearm-object-deletion']) {
    assert.throws(() => assertOneShotAllowed(env(operation, { CHAT_RUN_ID: chatRunId }),
      'agent-verify', 'run-evidence', chatRunId), /forbidden/, operation);
  }
  // One exact registration vector per operation, under the existing agent verify
  // task role and execution role.
  const registration = (command, { family = 'beta-anywear-agent-verify',
    taskRole = 'beta-anywear-agent-verify-task', executionRole = 'beta-anywear-agent-oneshot-execution' } = {}) => ({
    family,
    taskRoleArn: `arn:aws:iam::650880818323:role/${taskRole}`,
    executionRoleArn: `arn:aws:iam::650880818323:role/${executionRole}`,
    containerDefinitions: [{ name: 'OneShot', command }],
  });
  const register = (operationEnv, definition) => assertAwsAllowed(operationEnv,
    ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(definition)]);
  const evidence = ['node', 'dist/agent-verify.js', 'run-evidence', chatRunId];
  const children = ['node', 'dist/agent-verify.js', 'run-children', chatRunId];
  const paged = [...children, cursor];
  assert.doesNotThrow(() => register(evidenceEnv(), registration(evidence)));
  // `deploy-agent` still registers its unchanged schema-journal vector.
  assert.doesNotThrow(() => register(env('deploy-agent'),
    registration(['node', 'dist/agent-verify.js', 'schema-journal'])));
  // Issue #481: the child action's two vectors are registered under the same
  // family, task role and execution role.
  assert.doesNotThrow(() => register(evidenceEnv({ READ_ACTION: 'run-children' }), registration(children)));
  assert.doesNotThrow(() => register(evidenceEnv({ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: cursor }),
    registration(paged)));
  for (const [label, definition] of [
    ['a wrong task role', registration(evidence, { taskRole: 'beta-anywear-agent-migrate-task' })],
    ['a wrong execution role', registration(evidence, { executionRole: 'beta-anywear-one-shot-execution' })],
    ['the Service verify family', registration(evidence, { family: 'beta-anywear-verify' })],
    ['a reordered vector', registration(['node', chatRunId, 'dist/agent-verify.js', 'run-evidence'])],
    ['a missing run id', registration(['node', 'dist/agent-verify.js', 'run-evidence'])],
    ['a second argument', registration([...evidence, chatRunId])],
    ['the other operation\'s action', registration(['node', 'dist/agent-verify.js', 'schema-journal'])],
  ]) {
    assert.throws(() => register(evidenceEnv(), definition), /forbidden/, label);
  }
  // The child action's vector matrix: the cursor is part of the vector, so a
  // missing, extra or foreign cursor and the wire action's vector are refused.
  for (const [label, operationEnv, definition] of [
    ['a child vector under the wire dispatch', evidenceEnv(), registration(children)],
    ['the wire vector under the child dispatch', evidenceEnv({ READ_ACTION: 'run-children' }), registration(evidence)],
    ['a cursor the dispatch did not name',
      evidenceEnv({ READ_ACTION: 'run-children' }), registration(paged)],
    ['a page without the dispatched cursor',
      evidenceEnv({ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: cursor }), registration(children)],
    ['a second cursor', evidenceEnv({ READ_ACTION: 'run-children', CHAT_RUN_CURSOR: cursor }),
      registration([...paged, cursor])],
    ['a cursor on the wire vector', evidenceEnv(),
      registration([...evidence, cursor])],
  ]) {
    assert.throws(() => register(operationEnv, definition), /forbidden/, label);
  }
  // The other operation refuses this operation's vector.
  assert.throws(() => register(env('deploy-agent'), registration(evidence)), /forbidden/);
  assert.throws(() => register(env('deploy-agent'), registration(children)), /forbidden/);
  // No other operation registers the run-evidence vector at all.
  for (const operation of ['migrate', 'deploy-runtime', 'publish-client', 'deploy-platform']) {
    assert.throws(() => register(env(operation, { CHAT_RUN_ID: chatRunId }), registration(evidence)), /forbidden/, operation);
    assert.throws(() => register(env(operation, { CHAT_RUN_ID: chatRunId, READ_ACTION: 'run-children' }),
      registration(children)), /forbidden/, operation);
  }
  // Run, deregister and the log read stay scoped to the family the session carries.
  assertAwsAllowed(evidenceEnv(), ['ecs', 'run-task', '--task-definition',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:7']);
  assertAwsAllowed(evidenceEnv(), ['ecs', 'deregister-task-definition', '--task-definition',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:7']);
  assertAwsAllowed(evidenceEnv(), ['logs', 'get-log-events', '--log-group-name', '/anywear/beta/one-shot']);
  assert.throws(() => assertAwsAllowed(evidenceEnv(), ['ecs', 'run-task', '--task-definition',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-migrate:7']), /forbidden/);
  // The session carries the agent verify family and no deploy-session write.
  const policy = sessionPolicy('runtime', evidenceEnv());
  assert.match(policy, /beta-anywear-agent-verify/);
  assert.match(policy, /role\/beta-anywear-agent-verify-task/);
  assert.doesNotMatch(policy, /cloudformation:UpdateStack|ecs:BatchDeleteImage/);
  assert.deepEqual(families(evidenceEnv(), 'operation'), ['agent-verify']);
});

test('deploy authority is limited to the configured stack set', () => {
  assertDeployAllowed(env('deploy-platform'), 'AnyWearPlatformStack-beta');
  assertDeployAllowed(env('restore-release'), 'AnyWearPlatformStack-beta');
  assertDeployAllowed(env('deploy-foundation'), 'AnyWearFoundationStack');
  assertDeployAllowed(env('deploy-billing'), 'AnyWearBillingStack-beta');
  assertDeployAllowed(env('deploy-egress'), 'AnyWearEgressStack-beta');
  assertDeployAllowed(env('delete-egress'), 'AnyWearEgressStack-beta');
  assert.throws(() => assertDeployAllowed(env('deploy-platform'), 'AnyWearEgressStack-beta'), /forbidden/);
  assert.throws(() => assertDeployAllowed(env('deploy-platform'), 'AnyWearWorkloadStack-beta'), /forbidden/);
  assert.throws(() => assertDeployAllowed(env('deploy-platform'), 'AnyWearRuntimeStack-beta'), /forbidden/);
  assert.throws(() => assertDeployAllowed(env('deploy-egress'), 'AnyWearPlatformStack-beta'), /forbidden/);
});

test('AWS allow-list keeps reads, one-shots and retention updates scoped', () => {
  assertAwsAllowed(env('migrate'), ['cloudformation', 'describe-stacks']);
  assertAwsAllowed(env('deploy-platform'), ['ssm', 'get-parameters']);
  assert.throws(() => assertAwsAllowed(env('state'), ['ssm', 'get-parameters']), /forbidden/);
  // Issue #316: the read-only `state` entry reads the three ECS facts the deploy
  // proof reads, and nothing that could wait on, register or stop a task. Its
  // reviewed read set is exactly the four original reads plus those three.
  assert.deepEqual([...stateReads], ['sts/get-caller-identity', 'cloudformation/describe-stacks',
    'cloudformation/get-template', 'ssm/get-parameter', 'ecs/describe-services', 'ecs/list-tasks',
    'ecs/describe-tasks']);
  for (const pair of [['ecs', 'describe-services'], ['ecs', 'list-tasks'], ['ecs', 'describe-tasks']]) {
    assertAwsAllowed(env('state'), pair);
  }
  for (const forbidden of [['ecs', 'run-task'], ['ecs', 'register-task-definition', '--cli-input-json', '{}'],
    ['ecs', 'deregister-task-definition'], ['ecs', 'wait', 'services-stable'],
    ['ssm', 'get-parameters', '--names', '/anywear/beta/ecs_cluster_name']]) {
    assert.throws(() => assertAwsAllowed(env('state'), forbidden), /forbidden/, forbidden.join(' '));
  }
  assert.throws(() => assertAwsAllowed(env('migrate'), ['ssm', 'get-parameter', '--name', '/x', '--with-decryption']), /decryption is forbidden/);
  assert.throws(() => assertAwsAllowed(env('deploy-platform'), ['ecs', 'run-task']), /forbidden/);
  const lifecycle = { family: 'beta-anywear-lifecycle', taskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-lifecycle-task',
    executionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
    containerDefinitions: [{ name: 'OneShot', command: ['node', 'dist/ops/beta-lifecycle.js', 'status'] }] };
  assertAwsAllowed(env('set-testers', { TESTER_EMAILS: '[]' }), ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(lifecycle)]);
  assert.throws(() => assertAwsAllowed(env('deploy-platform'), ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(lifecycle)]), /forbidden/);
  // Issue #194: only the exact schema-journal verify registration is accepted,
  // and only for the operation that gained the verify family.
  const verify = { family: 'beta-anywear-verify',
    taskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-verification-task',
    executionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
    containerDefinitions: [{ name: 'OneShot', command: ['node', 'dist/verify.js', 'schema-journal'] }] };
  assertAwsAllowed(env('deploy-runtime'), ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(verify)]);
  assertAwsAllowed(env('deploy-runtime'), ['ecs', 'run-task', '--task-definition',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:7']);
  for (const command of [['node', 'dist/verify.js'], ['node', 'dist/verify.js', 'status'],
    ['node', 'dist/verify.js', 'schema-journal', 'extra'], ['node', 'dist/ops/beta-lifecycle.js', 'status']]) {
    assert.throws(() => assertAwsAllowed(env('deploy-runtime'), ['ecs', 'register-task-definition', '--cli-input-json',
      JSON.stringify({ ...verify, containerDefinitions: [{ name: 'OneShot', command }] })]), /forbidden/, command.join(' '));
  }
  assert.throws(() => assertAwsAllowed(env('deploy-platform'), ['ecs', 'register-task-definition', '--cli-input-json',
    JSON.stringify(verify)]), /forbidden/, 'the verify family belongs only to deploy-runtime');
  const wrongRole = { ...verify, taskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-lifecycle-task' };
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), ['ecs', 'register-task-definition', '--cli-input-json',
    JSON.stringify(wrongRole)]), /forbidden/, 'the verify family registers under the verification task role');
  assertAwsAllowed(env('deploy-platform'), ['logs', 'put-retention-policy']);
  assert.throws(() => assertAwsAllowed(env('migrate'), ['logs', 'put-retention-policy']), /forbidden/);
});

test('session policies carry only the operation\'s own families', () => {
  const deploy = sessionPolicy('deploy', env('deploy-platform'));
  assert.match(deploy, /cdk-hnb659fds-deploy-role-650880818323-ap-east-1/);
  assert.throws(() => sessionPolicy('deploy', env('state')), /Deploy credentials are forbidden/);
  const migration = sessionPolicy('runtime', env('migrate'));
  assert.match(migration, /beta-anywear-migrate/);
  assert.doesNotMatch(migration, /beta-anywear-lifecycle/);
  const state = sessionPolicy('runtime', env('state'));
  assert.match(state, /ssm:GetParameter/);
  assert.doesNotMatch(state, /ecs:RegisterTaskDefinition/);
  // Issue #316: the state session carries exactly the seven reviewed read actions —
  // every one already held by `beta-infra-runtime-role` — and stays inside the
  // 2048-byte inline limit. No simulate action, no task action, no write.
  const stateActions = JSON.parse(state).Statement.flatMap((statement) => [statement.Action].flat());
  assert.deepEqual(stateActions.sort(), ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate',
    'ecs:DescribeServices', 'ecs:DescribeTasks', 'ecs:ListTasks', 'ssm:GetParameter', 'sts:GetCallerIdentity']);
  assert.ok(state.length < 2048, `the state session policy is ${state.length} bytes`);
  assert.doesNotMatch(sessionPolicy('runtime', env('deploy-platform')), /ecs:RegisterTaskDefinition/);
  // Issue #194: `deploy-runtime` adds the verify family's register/run/PassRole
  // statements under the existing verification-task role, and the generated
  // policy stays inside the 2048-byte inline limit. The measured length is
  // recorded in the test failure message so a drift is visible.
  const runtime = sessionPolicy('runtime', env('deploy-runtime'));
  assert.match(runtime, /beta-anywear-verify/);
  assert.match(runtime, /beta-anywear-verification-task/);
  assert.doesNotMatch(runtime, /beta-anywear-lifecycle-task|beta-anywear-migration-task/);
  assert.ok(runtime.length < 2048, `deploy-runtime session policy is ${runtime.length} bytes`);
  assert.equal(JSON.parse(runtime).Version, '2012-10-17');
  // Issue #214: the preflight simulates the runtime session only, so only the
  // runtime session policy carries the simulator actions. The deploy session's
  // copy is gone; both roles' identity grants stay (#196 owns narrowing those).
  const actionsOf = (policy) => JSON.parse(policy).Statement.flatMap((statement) => [statement.Action].flat());
  for (const action of SIMULATE_ACTIONS) {
    assert.equal(actionsOf(sessionPolicy('deploy', env('deploy-platform'), 'operation')).includes(action), false,
      `the deploy session policy must not carry ${action}`);
    for (const operation of ['deploy-platform', 'deploy-runtime']) {
      assert.equal(actionsOf(sessionPolicy('runtime', env(operation), 'operation')).includes(action), true,
        `the ${operation} runtime session policy must carry ${action}`);
    }
  }
});

// Issue #421: the restricted runtime session of `deploy-runtime` gains exactly the
// migrate family's task-definition ARN and the existing migration task role, and
// only on the Service deploy chain's entry event. The manual (and unset-trigger)
// session keeps `verify` only, so a hand-dispatched gate can never register the
// migration task. The whole predicate is one narrowing helper, so the session, the
// register/run/deregister allow-list and `assertOneShotAllowed` are proven together.
test('the deploy-runtime runtime session carries the migrate family only for delivery_trigger=deploy', () => {
  const policyOf = (trigger) => sessionPolicy('runtime',
    env('deploy-runtime', trigger === undefined ? {} : { DELIVERY_TRIGGER: trigger }));
  const statementsOf = (policy) => JSON.parse(policy).Statement;
  const actionsOf = (policy) => statementsOf(policy).flatMap((statement) => [statement.Action].flat());
  const resourcesFor = (policy, action) => {
    const statement = statementsOf(policy).find((row) => [row.Action].flat().includes(action));
    return [statement?.Resource ?? []].flat();
  };

  // A manual dispatch, a publish trigger and an absent trigger keep the read-only
  // `verify` family: no migrate task definition and no migration task role.
  for (const trigger of [undefined, 'manual', 'publish']) {
    const scoped = env('deploy-runtime', trigger === undefined ? {} : { DELIVERY_TRIGGER: trigger });
    const policy = policyOf(trigger);
    assert.deepEqual(families(scoped, 'operation'), ['verify'], String(trigger));
    assert.equal(policy.includes('beta-anywear-migrate'), false, `no migrate family for ${trigger}`);
    assert.equal(policy.includes('beta-anywear-migration-task'), false, `no migration task role for ${trigger}`);
    assert.throws(() => assertOneShotAllowed(scoped, 'migrate'), /forbidden/, String(trigger));
    assert.ok(policy.length < 2048, `the ${trigger} session policy is ${policy.length} bytes`);
  }

  // The chain's `deploy` trigger adds exactly the two resource ARNs inside the
  // statements that already exist: no statement, identity grant, role or action is
  // added, and the policy stays inside the 2048-byte inline limit.
  const deployEnv = env('deploy-runtime', { DELIVERY_TRIGGER: 'deploy' });
  const deploy = policyOf('deploy');
  assert.deepEqual(families(deployEnv, 'operation'), ['verify', 'migrate']);
  const definitions = resourcesFor(deploy, 'ecs:RegisterTaskDefinition');
  assert.deepEqual(definitions.sort(), [
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-migrate:*',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-verify:*',
  ]);
  assert.deepEqual(resourcesFor(deploy, 'ecs:RunTask').sort(), definitions);
  const passRole = statementsOf(deploy).find((row) => [row.Action].flat().includes('iam:PassRole'));
  assert.deepEqual([passRole.Resource].flat().sort(), [
    'arn:aws:iam::650880818323:role/beta-anywear-migration-task',
    'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
    'arn:aws:iam::650880818323:role/beta-anywear-verification-task',
  ]);
  assert.deepEqual(passRole.Condition,
    { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } });
  assert.deepEqual(actionsOf(deploy), actionsOf(policyOf('manual')), 'no action is added');
  assert.equal(statementsOf(deploy).length, statementsOf(policyOf('manual')).length, 'no statement is added');
  assert.ok(deploy.length < 2048, `the deploy-trigger session policy is ${deploy.length} bytes`);
  assertOneShotAllowed(deployEnv, 'migrate');
  assertOneShotAllowed(deployEnv, 'verify', 'schema-journal');
  // The guard and the register/run/deregister allow-list agree with the session:
  // exactly the migrate family's own registration and ARNs are admitted on the
  // deploy trigger, and the manual dispatch refuses the same calls.
  const migrate = { family: 'beta-anywear-migrate',
    taskRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-migration-task',
    executionRoleArn: 'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
    containerDefinitions: [{ name: 'OneShot', command: ['node', 'dist/migrate.js'] }] };
  const migrateArn = 'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-migrate:4';
  assertAwsAllowed(deployEnv, ['ecs', 'register-task-definition', '--cli-input-json', JSON.stringify(migrate)]);
  assertAwsAllowed(deployEnv, ['ecs', 'run-task', '--task-definition', migrateArn]);
  assertAwsAllowed(deployEnv, ['ecs', 'deregister-task-definition', '--task-definition', migrateArn]);
  const manualEnv = env('deploy-runtime', { DELIVERY_TRIGGER: 'manual' });
  assert.throws(() => assertAwsAllowed(manualEnv, ['ecs', 'register-task-definition',
    '--cli-input-json', JSON.stringify(migrate)]), /forbidden/);
  assert.throws(() => assertAwsAllowed(manualEnv, ['ecs', 'run-task', '--task-definition', migrateArn]), /forbidden/);
  // No other operation gains the family, whatever trigger it advertises.
  for (const operation of ['deploy-platform', 'migrate', 'state', 'publish-client', 'deploy-agent']) {
    assert.equal(families(env(operation, { DELIVERY_TRIGGER: 'deploy' }), 'operation').includes('migrate'),
      operation === 'migrate', operation);
  }
});

// Issue #415 run 48044828173: `deploy-agent` registered
// `beta-anywear-agent-bootstrap`, but the runtime session's `iam:PassRole`
// statement only named the Service execution role, so `RegisterTaskDefinition`
// was refused with "no session policy allows the iam:PassRole action". The whole
// agent surface of that session is pinned here so the next denial cannot be a
// second one-shot family or a task-definition ARN the session forgot.
test('the deploy-agent runtime session passes the agent task and execution roles', () => {
  const policyOf = (operation) => JSON.parse(sessionPolicy('runtime', env(operation)));
  const statementFor = (operation, action) => policyOf(operation).Statement
    .find((statement) => [statement.Action].flat().includes(action));
  const resourcesOf = (statement) => [statement?.Resource ?? []].flat().sort();

  const agentPassRole = statementFor('deploy-agent', 'iam:PassRole');
  assert.ok(agentPassRole, 'deploy-agent must carry an iam:PassRole statement');
  assert.deepEqual(resourcesOf(agentPassRole), [
    'arn:aws:iam::650880818323:role/beta-anywear-agent-bootstrap-task',
    'arn:aws:iam::650880818323:role/beta-anywear-agent-migrate-task',
    'arn:aws:iam::650880818323:role/beta-anywear-agent-oneshot-execution',
    'arn:aws:iam::650880818323:role/beta-anywear-agent-verify-task',
  ]);
  assert.deepEqual(agentPassRole.Condition,
    { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } });

  // The same session registers exactly the three agent families' task definitions
  // and keeps the family-scoped deregister and the schema-journal log read.
  assert.deepEqual(resourcesOf(statementFor('deploy-agent', 'ecs:RegisterTaskDefinition')), [
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-bootstrap:*',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-migrate:*',
    'arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent-verify:*',
  ]);
  assert.ok(statementFor('deploy-agent', 'ecs:DeregisterTaskDefinition'), 'deregister stays granted');
  assert.ok(statementFor('deploy-agent', 'logs:GetLogEvents'), 'the schema-journal log read stays granted');
  const agentPolicy = sessionPolicy('runtime', env('deploy-agent'));
  assert.ok(agentPolicy.length < 2048, `the deploy-agent session policy is ${agentPolicy.length} bytes`);

  // A non-agent operation keeps the generic execution role and never gains the
  // agent one.
  for (const [operation, taskRole] of [['migrate', 'beta-anywear-migration-task'],
    ['deploy-runtime', 'beta-anywear-verification-task']]) {
    const passRole = statementFor(operation, 'iam:PassRole');
    assert.deepEqual(resourcesOf(passRole), [
      `arn:aws:iam::650880818323:role/${taskRole}`,
      'arn:aws:iam::650880818323:role/beta-anywear-one-shot-execution',
    ].sort(), `${operation} keeps the Service execution role`);
    assert.equal(resourcesOf(passRole)
      .includes('arn:aws:iam::650880818323:role/beta-anywear-agent-oneshot-execution'), false,
    `${operation} must not gain the agent execution role`);
  }
});

// Issue #195: the bake runs only inside `deploy-runtime`, and its two new grants
// are installed by a Platform deploy. The read table, the session policy and the
// call allow-list are scoped together so no other operation requires them and
// `deploy-runtime` still does.
test('the runtime read set is scoped to the operation that performs the read', () => {
  const bakeReads = ['cloudwatch/get-metric-statistics', 'cloudwatch/describe-alarms', 'logs/filter-log-events'];
  assert.deepEqual(Object.keys(readOperations).sort(), [...bakeReads].sort());
  // Issue #415: `deploy-agent` runs its own bake and reads the two CloudWatch
  // families; `logs/filter-log-events` stays the Service worker bake's read alone.
  for (const pair of bakeReads) {
    assert.ok(pair in reads, `${pair} stays in the reviewed reads table`);
    const expected = pair === 'logs/filter-log-events' ? ['deploy-runtime'] : ['deploy-runtime', 'deploy-agent'];
    assert.deepEqual(readOperations[pair], expected);
    assert.equal(operationReads(env('deploy-platform')).includes(pair), false, `${pair} is not a Platform-deploy read`);
    assert.equal(operationReads(env('deploy-runtime')).includes(pair), true, `${pair} is a deploy-runtime read`);
    assert.equal(operationReads(env('deploy-agent')).includes(pair),
      pair !== 'logs/filter-log-events', `${pair} is a deploy-agent read only when the agent bake uses it`);
  }
  // The universal reads remain in every operation's set.
  for (const pair of ['cloudformation/describe-stacks', 'ssm/get-parameters', 'logs/describe-log-groups']) {
    assert.equal(operationReads(env('migrate')).includes(pair), true, `${pair} is universal`);
  }
  assert.throws(() => assertAwsAllowed(env('deploy-platform'), ['cloudwatch', 'describe-alarms']), /forbidden/);
  assert.throws(() => assertAwsAllowed(env('migrate'), ['logs', 'filter-log-events']), /forbidden/);
  assertAwsAllowed(env('deploy-runtime'), ['cloudwatch', 'describe-alarms']);
  assertAwsAllowed(env('deploy-runtime'), ['logs', 'filter-log-events']);
  assertAwsAllowed(env('deploy-agent'), ['cloudwatch', 'describe-alarms']);
  assert.throws(() => assertAwsAllowed(env('deploy-agent'), ['logs', 'filter-log-events']), /forbidden/);
  const platform = sessionPolicy('runtime', env('deploy-platform'));
  assert.doesNotMatch(platform, /cloudwatch:DescribeAlarms|logs:FilterLogEvents|cloudwatch:GetMetricStatistics/);
  const runtime = sessionPolicy('runtime', env('deploy-runtime'));
  assert.match(runtime, /cloudwatch:DescribeAlarms/);
  assert.match(runtime, /logs:FilterLogEvents/);
  const agent = sessionPolicy('runtime', env('deploy-agent'));
  assert.match(agent, /cloudwatch:DescribeAlarms/);
  assert.doesNotMatch(agent, /logs:FilterLogEvents/);
  // The read-only state session keeps its own narrower set and never gains a bake read.
  const stateOnly = sessionPolicy('runtime', env('state'));
  assert.doesNotMatch(stateOnly, /cloudwatch|logs:FilterLogEvents|iam:Simulate/);
  assert.match(stateOnly, /ecs:DescribeServices/);
});

// Issue #254: `deploy-runtime` may issue exactly one Base-stack parameter update
// through the deploy session after its Runtime stack is terminal. The whole
// argument vector is compared with the builder that constructs it, so every other
// operation, session, stack, parameter, reordering or added flag stays refused.
test('the deploy session allows only the exact Base-stack origin update vector for deploy-runtime', () => {
  const update = (value = 'beta-anywear-api-1554590841.ap-east-1.elb.amazonaws.com') =>
    ['cloudformation', 'update-stack', '--stack-name', 'AnyWearPlatformStack-beta',
      '--use-previous-template', '--parameters', 'ParameterKey=BootstrapVersion,UsePreviousValue=true',
      `ParameterKey=ApiOriginDomainName,ParameterValue=${value}`, '--capabilities', 'CAPABILITY_NAMED_IAM'];
  assert.doesNotThrow(() => assertAwsAllowed(env('deploy-runtime'), update(), 'operation', 'deploy'));
  // The read-only runtime session never performs the write.
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), update()), /forbidden/);
  // Every other operation is refused, including the other Base deployers.
  for (const operation of ['deploy-platform', 'restore-release', 'deploy-egress', 'delete-egress',
    'stop-runtime', 'deploy-foundation', 'deploy-billing', 'migrate', 'state']) {
    assert.throws(() => assertAwsAllowed(env(operation), update(), 'operation', 'deploy'),
      /forbidden for the deploy session/, operation);
  }
  const replace = (from, to) => update().map((arg) => (arg === from ? to : arg));
  // Another stack, a widened parameter set, and every other call shape fail closed.
  for (const stack of ['AnyWearRuntimeStack-beta', 'AnyWearEgressStack-beta']) {
    assert.throws(() => assertAwsAllowed(env('deploy-runtime'), replace('AnyWearPlatformStack-beta', stack),
      'operation', 'deploy'), /forbidden/, stack);
  }
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'),
    update().filter((arg) => arg !== '--use-previous-template'), 'operation', 'deploy'),
  /forbidden/, 'the previous template is mandatory');
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'),
    replace('CAPABILITY_NAMED_IAM', 'CAPABILITY_IAM'), 'operation', 'deploy'), /forbidden/, 'wrong capability');
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'),
    [...update(), '--capabilities', 'CAPABILITY_IAM'], 'operation', 'deploy'), /forbidden/, 'extra capability');
  for (const widening of [['--template-body', 'file://template.json'], ['--template-url', 'https://example/t.json'],
    ['--role-arn', 'arn:aws:iam::650880818323:role/cdk-hnb659fds-cfn-exec-role-650880818323-ap-east-1'],
    ['--cli-input-json', 'file://update.json']]) {
    assert.throws(() => assertAwsAllowed(env('deploy-runtime'), [...update(), ...widening],
      'operation', 'deploy'), /forbidden/, widening[0]);
  }
  // Issue #254 review: every optional AWS CLI flag is outside the exact vector, so
  // appending any of it — with its value where the CLI takes one — is refused.
  for (const widening of [['--tags', 'Key=Name,Value=review'],
    ['--notification-arns', 'arn:aws:sns:ap-east-1:650880818323:topic'],
    ['--stack-policy-body', 'file://policy.json'], ['--stack-policy-url', 'https://example/policy.json'],
    ['--disable-rollback'], ['--rollback-configuration', 'RollbackTriggers=[],MonitoringTimeInMinutes=1'],
    ['--timeout-in-minutes', '30']]) {
    assert.throws(() => assertAwsAllowed(env('deploy-runtime'), [...update(), ...widening],
      'operation', 'deploy'), /forbidden/, widening[0]);
  }
  // The vector is order- and count-exact: a reorder or a duplicate is refused.
  const reordered = [...update()];
  [reordered[4], reordered[5]] = [reordered[5], reordered[4]];
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), reordered, 'operation', 'deploy'),
    /forbidden/, 'reordered');
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), [...update(), '--capabilities', 'CAPABILITY_NAMED_IAM'],
    'operation', 'deploy'), /forbidden/, 'duplicated capability pair');
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), [...update(), 'AnyWearPlatformStack-beta'],
    'operation', 'deploy'), /forbidden/, 'duplicated stack name');
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), update('not a domain'),
    'operation', 'deploy'), /forbidden/, 'a non-DNS origin value');
  assert.throws(() => assertAwsAllowed(env('deploy-runtime'), [
    'cloudformation', 'update-stack', '--stack-name', 'AnyWearPlatformStack-beta', '--use-previous-template',
    '--parameters', 'ParameterKey=ApiOriginDomainName,ParameterValue=beta-anywear-api-1554590841.ap-east-1.elb.amazonaws.com',
    '--capabilities', 'CAPABILITY_NAMED_IAM'], 'operation', 'deploy'), /forbidden/, 'the bootstrap parameter is required');
  // The production argument builder is exactly the shape the allow-list admits.
  const args = apiOriginUpdateArguments('beta-anywear-api-1554590841.ap-east-1.elb.amazonaws.com');
  assert.deepEqual(args, update());
  assert.doesNotThrow(() => assertAwsAllowed(env('deploy-runtime'), args, 'operation', 'deploy'));
});

// Issue #254: the generated deploy-session policy carries the one write action on
// the Base stack for `deploy-runtime` only, and stays inside the 2048-character
// inline limit.
test('the deploy-session policy carries UpdateStack only for deploy-runtime', () => {
  const actionsOf = (policy) => JSON.parse(policy).Statement.flatMap((statement) => [statement.Action].flat());
  const runtime = sessionPolicy('deploy', env('deploy-runtime'));
  assert.ok(actionsOf(runtime).includes('cloudformation:UpdateStack'));
  assert.match(runtime, /stack\/AnyWearPlatformStack-beta\/\*/);
  assert.ok(runtime.length < 2048, `deploy-runtime deploy session policy is ${runtime.length} bytes`);
  for (const operation of ['deploy-platform', 'restore-release', 'stop-runtime', 'deploy-egress']) {
    const policy = sessionPolicy('deploy', env(operation));
    assert.equal(actionsOf(policy).includes('cloudformation:UpdateStack'), false, operation);
    assert.doesNotMatch(policy, /AnyWearPlatformStack-beta/, operation);
    assert.ok(policy.length < 2048, `${operation} deploy session policy is ${policy.length} bytes`);
  }
});

// Issue #344: the Client publication changes no stack and runs under its own
// session. Its read set is closed to the three calls the live-interface resolution
// makes, its two writes are compared as whole argument vectors, and the session
// policy it assumes grants the reads plus S3 on the resolved bucket and CloudFront
// on the resolved distribution — inside the 2048-byte inline limit.
test('publish-client changes no stack, reads three calls and writes exactly two', () => {
  const publication = env('publish-client');
  const live = { bucket: 'anywear-beta-client-bucket', distribution_id: 'E1ABC2DEF3GHIJ',
    api_base_url: 'https://d111111abcdef8.cloudfront.net', cognito_user_pool_id: 'ap-east-1_pool',
    cognito_client_id: 'client-id' };
  assert.deepEqual(operationBoundary(publication),
    { workflow: '.github/workflows/mutate.yml', family: 'beta-publish', readOnly: false });
  assert.equal(operationFamilies['publish-client'], 'beta-publish');
  // No stack, no one-shot family and no deploy authority: the publication writes S3
  // and CloudFront and nothing else, so the change scope is empty.
  assert.deepEqual(changedStackNames('publish-client'), []);
  assert.deepEqual(operationRoles['publish-client'], []);
  assert.deepEqual(families(publication, 'operation'), []);
  assert.throws(() => assertDeployAllowed(publication, 'AnyWearPlatformStack-beta'), /forbidden/);
  assert.throws(() => assertOneShotAllowed(publication, 'lifecycle', 'status'), /forbidden/);

  // The closed read set, and nothing beside it.
  assert.deepEqual(closedReadSets['publish-client'],
    ['sts/get-caller-identity', 'cloudformation/describe-stacks', 'ssm/get-parameter']);
  assert.deepEqual(operationReads(publication), [...closedReadSets['publish-client']]);
  for (const pair of closedReadSets['publish-client']) {
    assert.doesNotThrow(() => assertAwsAllowed(publication, pair.split('/'), 'operation', 'client-publish'), pair);
  }
  for (const forbidden of [['ssm', 'get-parameters'], ['cloudformation', 'get-template'],
    ['cloudformation', 'list-stack-resources'], ['ecs', 'describe-services'], ['ecr', 'describe-images'],
    ['logs', 'describe-log-groups'], ['s3', 'ls'], ['secretsmanager', 'get-secret-value'],
    ['cloudformation', 'update-stack'], ['ecs', 'register-task-definition', '--cli-input-json', '{}']]) {
    assert.throws(() => assertAwsAllowed(publication, forbidden, 'operation', 'client-publish'),
      /forbidden for the client-publish session/, forbidden.join(' '));
  }
  // The other session refuses the same call, and a write outside its own session is
  // never admitted by the read path.
  assert.throws(() => assertAwsAllowed(publication, ['ssm', 'get-parameters']), /forbidden/);
  // The runtime read table is unchanged by the closed set: another operation still
  // reads the calls it performs.
  assert.equal(operationReads(env('deploy-platform')).includes('ssm/get-parameters'), true);

  // The two writes, exactly.
  const sync = clientSyncArguments(live.bucket);
  const invalidation = clientInvalidationArguments(live.distribution_id);
  assert.doesNotThrow(() => assertAwsAllowed(publication, sync, 'operation', 'client-publish', live));
  assert.doesNotThrow(() => assertAwsAllowed(publication, invalidation, 'operation', 'client-publish', live));
  assert.throws(() => assertAwsAllowed(publication, sync, 'operation', 'client-publish'), /forbidden/,
    'nothing is writable before the live interface is resolved');
  const refused = [
    ['s3', 'cp', CLIENT_DIST_DIRECTORY, `s3://${live.bucket}`, '--delete'],
    ['s3', 'rm', `s3://${live.bucket}`, '--recursive'],
    ['s3', 'sync', '.', `s3://${live.bucket}`, '--delete'],
    ['s3', 'sync', CLIENT_DIST_DIRECTORY, 's3://another-bucket', '--delete'],
    ['s3', 'sync', CLIENT_DIST_DIRECTORY, `s3://${live.bucket}`],
    ['s3', 'sync', CLIENT_DIST_DIRECTORY, `s3://${live.bucket}`, '--delete', '--acl', 'public-read'],
    ['s3', 'sync', CLIENT_DIST_DIRECTORY, `s3://${live.bucket}`, '--delete', '--delete'],
    ['s3', 'sync', CLIENT_DIST_DIRECTORY, `s3://${live.bucket}`, '--dryrun', '--delete'],
    ['cloudfront', 'update-distribution', '--id', live.distribution_id],
    ['cloudfront', 'create-invalidation', '--distribution-id', 'E9ZZZZZZZZZZZZ', '--paths', '/*'],
    ['cloudfront', 'create-invalidation', '--distribution-id', live.distribution_id, '--paths', '/index.html'],
    ['cloudfront', 'create-invalidation', '--distribution-id', live.distribution_id, '--paths', '/*', '--paths', '/*'],
    ['cloudfront', 'create-invalidation', '--paths', '/*', '--distribution-id', live.distribution_id],
    [...invalidation, '--invalidation-batch', 'file://batch.json'],
  ];
  for (const args of refused) {
    assert.throws(() => assertAwsAllowed(publication, args, 'operation', 'client-publish', live),
      /forbidden for the client-publish session/, args.join(' '));
  }
  // The session belongs to this operation: another operation's dispatch cannot use
  // it, and neither can a purpose other than the operation itself.
  for (const other of ['deploy-platform', 'deploy-runtime', 'migrate', 'state']) {
    assert.throws(() => assertAwsAllowed(env(other), sync, 'operation', 'client-publish', live),
      /forbidden for the client-publish session/, other);
  }
  assert.throws(() => assertAwsAllowed(publication, sync, 'qualification', 'client-publish', live), /forbidden/);

  // The resolution session is the read-only half: the same reads, no write.
  const resolution = JSON.parse(sessionPolicy('client-publish', publication));
  assert.deepEqual(resolution.Statement.flatMap(statement => [statement.Action].flat()).sort(),
    ['cloudformation:DescribeStacks', 'ssm:GetParameter', 'sts:GetCallerIdentity']);
  assert.equal(JSON.stringify(resolution).includes('s3:'), false, 'the resolution session writes nothing');
  // The publication session is the reads plus exactly the two writes' actions.
  const policy = sessionPolicy('client-publish', publication, 'operation', live);
  assert.ok(policy.length < 2048, `the client-publish session policy is ${policy.length} bytes`);
  assert.deepEqual(JSON.parse(policy).Statement.flatMap(statement => [statement.Action].flat()).sort(), [
    'cloudformation:DescribeStacks',
    'cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation',
    's3:DeleteObject', 's3:GetBucketLocation', 's3:GetObject', 's3:ListBucket', 's3:PutObject',
    'ssm:GetParameter', 'sts:GetCallerIdentity',
  ]);
  assert.match(policy, /arn:aws:s3:::anywear-beta-client-bucket/);
  assert.match(policy, /arn:aws:s3:::anywear-beta-client-bucket\/\*/);
  assert.match(policy, /arn:aws:cloudfront::650880818323:distribution\/E1ABC2DEF3GHIJ/);
  for (const forbidden of ['secretsmanager:', 'ecs:', 'iam:', 'kms:', 's3:DeleteBucket', 's3:PutBucket',
    'cloudfront:UpdateDistribution', 'cloudformation:UpdateStack']) {
    assert.equal(policy.includes(forbidden), false, forbidden);
  }
  // The session belongs to the publication operation alone.
  for (const other of ['deploy-platform', 'deploy-runtime', 'migrate', 'state']) {
    assert.throws(() => sessionPolicy('client-publish', env(other), 'operation', live),
      /Client publish credentials are forbidden/, other);
    assert.throws(() => sessionPolicy('client-publish', env(other)), /Client publish credentials are forbidden/, other);
  }
});

test('the protected executor gate binds repository, workflow, source, account and region', () => {
  assert.equal(assertProtectedExecutor(infraSha, env('deploy-platform')).sha, infraSha);
  for (const overrides of [{ GITHUB_SHA: '6'.repeat(40) }, { GITHUB_SHA: 'short' }, { GITHUB_REF: 'refs/heads/other' },
    { AWS_ACCOUNT_ID: '1' }, { AWS_REGION: 'us-east-1' },
    { GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Client/.github/workflows/x.yml@refs/heads/main' }]) {
    assert.throws(() => assertProtectedExecutor(infraSha, env('deploy-platform', overrides)));
  }
  // Issue #266: the current run's repository is matched by its immutable numeric
  // id and the workflow ref against the run's own full name, so the same reviewed
  // executor is accepted under either owner. A wrong id, a wrong workflow file and
  // a foreign full name still fail closed.
  const transferred = env('deploy-platform', { GITHUB_REPOSITORY: 'anywear-ai/AnyWear-Infra',
    GITHUB_WORKFLOW_REF: 'anywear-ai/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main' });
  assert.equal(assertProtectedExecutor(infraSha, transferred).repository, 'anywear-ai/AnyWear-Infra');
  assert.deepEqual(operationBoundary(transferred), { workflow: '.github/workflows/mutate.yml', family: 'beta-deploy', readOnly: false });
  for (const overrides of [{ GITHUB_REPOSITORY_ID: '1409047264' }, { GITHUB_REPOSITORY_ID: '1158460323' },
    { GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/production.yml@refs/heads/main' }]) {
    assert.throws(() => assertProtectedExecutor(infraSha, env('deploy-platform', overrides)), /Protected executor|workflow required/);
  }
  // AnyWear-E2E executes from its own pinned checkout and states the observed
  // Infra revision explicitly. Its run SHA is the executor identity, so it must
  // not be forced to equal the Infra helper SHA.
  const e2e = (overrides = {}) => env('deploy-platform', { GITHUB_REPOSITORY: 'git-malu/AnyWear-E2E',
    GITHUB_REPOSITORY_ID: '1317091305', GITHUB_SHA: '6'.repeat(40),
    GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-E2E/.github/workflows/beta-e2e.yml@refs/heads/main', ...overrides });
  const executor = assertProtectedExecutor(infraSha, e2e());
  assert.equal(executor.repository, 'git-malu/AnyWear-E2E');
  assert.equal(executor.sha, infraSha);
  assert.equal(executor.workflow_path, '.github/workflows/beta-e2e.yml');
  // The same E2E executor is accepted under the new owner, and the numeric id is
  // still the branch that selects the E2E allow-list.
  assert.equal(assertProtectedExecutor(infraSha, e2e({ GITHUB_REPOSITORY: 'anywear-ai/AnyWear-E2E',
    GITHUB_WORKFLOW_REF: 'anywear-ai/AnyWear-E2E/.github/workflows/beta-e2e.yml@refs/heads/main' })).repository,
  'anywear-ai/AnyWear-E2E');
  assert.throws(() => assertProtectedExecutor(infraSha, e2e({ GITHUB_REPOSITORY_ID: '1409047265' })), /workflow required/);
  assert.throws(() => assertProtectedExecutor(infraSha, e2e({ GITHUB_WORKFLOW_REF:
    'git-malu/AnyWear-E2E/.github/workflows/other.yml@refs/heads/main' })), /workflow required/);
  assert.throws(() => assertProtectedExecutor(infraSha, e2e({ GITHUB_REF: 'refs/heads/feature' })), /Protected executor/);
  assert.throws(() => assertProtectedExecutor(infraSha, e2e({ GITHUB_SHA: '7'.repeat(39) })), /Protected executor/);
});
