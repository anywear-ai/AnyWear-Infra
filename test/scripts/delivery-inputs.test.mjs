import test from 'node:test';
import assert from 'node:assert/strict';
import { DELIVERY_TRIGGERS, DELIVERY_TRIGGER_OPERATIONS, dispatchingRunUrl, validateClientInputs,
  validateDeliveryInput } from '../../scripts/lib/delivery-inputs.mjs';
import { validateOperationInputs } from '../../scripts/runtime-operation.mjs';
import { RELEASE_IDENTITY_OPERATIONS } from '../../scripts/lib/release-inputs.mjs';
import { workflowOperations } from '../../scripts/lib/operation-boundaries.mjs';

// #226/#344: the deploy chain's and the Client publication chain's context is
// accepted only by the two operations that carry it. These cases drive the
// credential-free validators, so every refusal is proven to happen before any job
// holds a token, an environment or an OIDC identity.
const serviceCommit = 'b'.repeat(40);
const agentCommit = 'c'.repeat(40);
const chatRunId = '146d1706-56d0-438b-8a6a-1225b9c37e1e';
const clientRunId = '40123456789';
const clientBundleDigest = 'd'.repeat(64);
const dispatchedBy = 'https://github.com/git-malu/AnyWear-Service/actions/runs/40123456789';
const clientDispatchedBy = 'https://github.com/git-malu/AnyWear-Client/actions/runs/40123456790';
// #385 removed this duplicate-fixture pattern from entry-surface.test.mjs: the local
// `mutateOperations` array was a second statement of `workflowOperations`, so the two
// could drift while both looked authoritative. #454 removes it here too, so the set
// this file drives is the menu itself.
const mutateOperations = workflowOperations['.github/workflows/mutate.yml'];
assert.ok(Array.isArray(mutateOperations), 'operation-boundaries.mjs must name the mutate.yml operations');
const env = (overrides = {}) => ({
  GITHUB_REPOSITORY: 'git-malu/AnyWear-Infra', GITHUB_REPOSITORY_ID: '1409047265', GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: 'git-malu/AnyWear-Infra/.github/workflows/mutate.yml@refs/heads/main',
  AWS_ACCOUNT_ID: '650880818323', AWS_REGION: 'ap-east-1', ENABLE_BETA_MUTATION: 'true',
  INFRA_OPERATION: 'deploy-runtime', INFRA_RETENTION_PROTECTION: 'true',
  SERVICE_ARTIFACT_TAG: `service-artifacts-${serviceCommit}`, SERVICE_COMMIT: serviceCommit,
  TESTER_EMAILS: '[]', DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: '',
  CLIENT_RUN_ID: '', CLIENT_RUN_ATTEMPT: '', CLIENT_BUNDLE_DIGEST: '', ...overrides,
});
const operationEnv = (operation, overrides = {}) => {
  const release = RELEASE_IDENTITY_OPERATIONS.includes(operation);
  return env({
    INFRA_OPERATION: operation,
    SERVICE_ARTIFACT_TAG: release ? `service-artifacts-${serviceCommit}` : '',
    SERVICE_COMMIT: release ? serviceCommit : '',
    // The agent deployment requires the agent identity and the Service commit it
    // was sealed against; without them the full preflight refuses before this
    // file's subject. It belongs to no other assertion here.
    ...(operation === 'deploy-agent' ? {
      AGENT_ARTIFACT_TAG: `agent-artifacts-${agentCommit}`,
      AGENT_COMMIT: agentCommit,
      SERVICE_COMMIT: serviceCommit } : {}),
    // Issue #463: the one-run diagnostic requires the same sealed agent identity
    // (with its Service provenance) plus its one chat run id; without them the
    // full preflight refuses before this file's subject.
    ...(operation === 'read-agent-run' ? {
      AGENT_ARTIFACT_TAG: `agent-artifacts-${agentCommit}`,
      AGENT_COMMIT: agentCommit,
      SERVICE_COMMIT: serviceCommit,
      CHAT_RUN_ID: chatRunId } : {}),
    // The re-arm operation requires its own composed input pair; without it the
    // full preflight refuses before this file's subject. It belongs to no other
    // assertion here.
    ...(operation === 'rearm-object-deletion' ? {
      OBJECT_DELETION_MANIFEST_ID: '5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
      OBJECT_DELETION_EXPECTED_GENERATION: '7' } : {}),
    ...overrides,
  });
};
// A publication dispatch as the Client handoff sends it: `publish`, the Client run
// URL, and the three publication inputs.
const clientEnv = (overrides = {}) => operationEnv('publish-client', {
  DELIVERY_TRIGGER: 'publish', DISPATCHED_BY: clientDispatchedBy,
  CLIENT_RUN_ID: clientRunId, CLIENT_RUN_ATTEMPT: '2', CLIENT_BUNDLE_DIGEST: clientBundleDigest, ...overrides });

test('delivery-runtime accepts deploy with a run URL and manual without one', () => {
  // `publish` is the Client chain's event, and `release` is not declared: a version
  // tag asserts the sealed artifact and never reaches this workflow.
  assert.deepEqual(DELIVERY_TRIGGERS, ['deploy', 'manual', 'publish']);
  assert.deepEqual(DELIVERY_TRIGGER_OPERATIONS, ['deploy-runtime', 'publish-client']);
  assert.deepEqual(validateDeliveryInput(env({ DELIVERY_TRIGGER: 'deploy', DISPATCHED_BY: dispatchedBy })),
    { delivery_trigger: 'deploy', dispatched_by: dispatchedBy });
  assert.deepEqual(validateDeliveryInput(env()), { delivery_trigger: 'manual', dispatched_by: '' });
  // The full credential-free validation accepts both, and it is the same call the
  // preflight and the operation make.
  assert.doesNotThrow(() => validateOperationInputs(env({ DELIVERY_TRIGGER: 'deploy', DISPATCHED_BY: dispatchedBy })));
  assert.doesNotThrow(() => validateOperationInputs(env()));
});

test('deploy-runtime refuses an undeclared release trigger in the credential-free preflight', () => {
  // `release` is no longer a declared value; a pre-change payload that still carries it
  // fails the enum refusal, which names the three accepted triggers.
  assert.equal(DELIVERY_TRIGGERS.includes('release'), false);
  assert.throws(() => validateOperationInputs(env({ DELIVERY_TRIGGER: 'release', DISPATCHED_BY: dispatchedBy })),
    /deploy-runtime requires an explicit delivery trigger: deploy, manual, publish/);
  assert.throws(() => validateDeliveryInput(env({ DELIVERY_TRIGGER: 'release', DISPATCHED_BY: dispatchedBy })),
    /requires an explicit delivery trigger/);
});

test('deploy-runtime requires a run URL for deploy and none for manual', () => {
  for (const bad of [undefined, '', 'http://github.com/git-malu/AnyWear-Service/actions/runs/1',
    'https://github.com/git-malu/AnyWear-Service', 'https://github.com/git-malu/AnyWear-Service/actions/runs/',
    'https://github.com/git-malu/AnyWear-Service/actions/runs/00', ` ${dispatchedBy}`, 'https://example.com/a/b/actions/runs/1']) {
    assert.throws(() => validateDeliveryInput(env({ DELIVERY_TRIGGER: 'deploy', DISPATCHED_BY: bad })),
      /delivery_trigger=deploy requires the dispatching run URL as dispatched_by/, String(bad));
  }
  assert.throws(() => validateDeliveryInput(env({ DISPATCHED_BY: dispatchedBy })),
    /delivery_trigger=manual accepts no dispatched_by/);
  assert.throws(() => validateDeliveryInput(env({ DELIVERY_TRIGGER: 'merge' })), /requires an explicit delivery trigger/);
  assert.throws(() => validateDeliveryInput(env({ DELIVERY_TRIGGER: '' })), /requires an explicit delivery trigger/);
});

// #344: the Client publication accepts the Client chain's `publish` and a manual
// dispatch, and nothing else. `deploy` belongs to the Runtime deployment, and the
// two events are not interchangeable even though both name an upstream run URL.
test('publish-client accepts publish with a run URL and manual without one', () => {
  assert.doesNotThrow(() => validateOperationInputs(clientEnv()));
  assert.deepEqual(validateDeliveryInput(clientEnv()),
    { delivery_trigger: 'publish', dispatched_by: clientDispatchedBy });
  assert.doesNotThrow(() => validateOperationInputs(operationEnv('publish-client', {
    CLIENT_RUN_ID: clientRunId, CLIENT_RUN_ATTEMPT: '2', CLIENT_BUNDLE_DIGEST: clientBundleDigest })));
  for (const trigger of ['deploy', 'release']) {
    assert.throws(() => validateDeliveryInput(clientEnv({ DELIVERY_TRIGGER: trigger })),
      trigger === 'release' ? /requires an explicit delivery trigger/ : /refuses delivery_trigger=deploy/, trigger);
  }
  assert.throws(() => validateDeliveryInput(clientEnv({ DISPATCHED_BY: '' })),
    /delivery_trigger=publish requires the dispatching run URL as dispatched_by/);
  assert.throws(() => validateDeliveryInput(clientEnv({ DELIVERY_TRIGGER: 'manual', DISPATCHED_BY: clientDispatchedBy })),
    /delivery_trigger=manual accepts no dispatched_by/);
  // The Runtime operation refuses the Client chain's event symmetrically.
  assert.throws(() => validateDeliveryInput(env({ DELIVERY_TRIGGER: 'publish', DISPATCHED_BY: clientDispatchedBy })),
    /refuses delivery_trigger=publish/);
});

// #344: the Client publication identity. All three values are required for the one
// operation that publishes and refused on every other operation, so a publication
// identity cannot ride a deployment.
test('the Client publication identity is required by publish-client and refused elsewhere', () => {
  assert.deepEqual(validateClientInputs(clientEnv()), {
    client_run_id: Number(clientRunId), client_run_attempt: 2, client_bundle_digest: clientBundleDigest });
  for (const [name, values] of Object.entries({
    CLIENT_RUN_ID: ['', '0', '00', '-1', 'run-1', ' 4', '1.5'],
    CLIENT_RUN_ATTEMPT: ['', '0', '00', '-2', 'attempt'],
    CLIENT_BUNDLE_DIGEST: ['', 'D'.repeat(64), 'd'.repeat(63), 'd'.repeat(65), `sha256:${'d'.repeat(64)}`, `${'d'.repeat(64)} `],
  })) {
    for (const value of values) {
      assert.throws(() => validateClientInputs(clientEnv({ [name]: value })),
        /requires a positive-integer|client_bundle_digest/, `${name}=${JSON.stringify(value)}`);
    }
  }
  // The order is the workflow's, and the refusal names the missing input.
  assert.throws(() => validateClientInputs(clientEnv({ CLIENT_RUN_ID: '' })), /positive-integer client_run_id/);
  assert.throws(() => validateClientInputs(clientEnv({ CLIENT_RUN_ATTEMPT: '' })), /positive-integer client_run_attempt/);
  assert.throws(() => validateClientInputs(clientEnv({ CLIENT_BUNDLE_DIGEST: '' })), /client_bundle_digest/);
  // Every other operation refuses a supplied value, in the credential-free preflight.
  for (const operation of mutateOperations.filter(candidate => candidate !== 'publish-client')) {
    assert.doesNotThrow(() => validateOperationInputs(operationEnv(operation)), operation);
    for (const overrides of [{ CLIENT_RUN_ID: clientRunId }, { CLIENT_RUN_ATTEMPT: '2' },
      { CLIENT_BUNDLE_DIGEST: clientBundleDigest }]) {
      assert.throws(() => validateOperationInputs(operationEnv(operation, overrides)),
        /accepts no client_run_id, client_run_attempt or client_bundle_digest/, `${operation} ${JSON.stringify(overrides)}`);
    }
  }
});

test('the other fourteen operations refuse a delivery trigger and a dispatching run', () => {
  const others = mutateOperations.filter(operation => !DELIVERY_TRIGGER_OPERATIONS.includes(operation));
  assert.equal(others.length, 14);
  // #454: `deploy-agent` is the operation the old count lost. Keep it named so it
  // cannot leave this loop silently again. #463 added `read-agent-run` last.
  assert.ok(others.includes('deploy-agent'),
    'deploy-agent must be in the refused set: fourteen is the menu minus the two delivery-trigger operations');
  assert.ok(others.includes('read-agent-run'),
    'read-agent-run must be in the refused set: fourteen is the menu minus the two delivery-trigger operations');
  for (const operation of others) {
    // A manual dispatch of that operation sends the workflow defaults, which are
    // inert here: the operation takes no entry event and no dispatching run.
    assert.doesNotThrow(() => validateOperationInputs(operationEnv(operation)), operation);
    for (const trigger of ['deploy', 'release', 'publish']) {
      assert.throws(() => validateOperationInputs(operationEnv(operation, { DELIVERY_TRIGGER: trigger })),
        /accepts no entry event/, `${operation} ${trigger}`);
    }
    assert.throws(() => validateOperationInputs(operationEnv(operation, { DISPATCHED_BY: dispatchedBy })),
      /accepts no dispatched_by/, operation);
  }
});

test('the dispatch key is the dispatching run URL', () => {
  assert.equal(dispatchingRunUrl(env()), 'https://github.com/git-malu/AnyWear-Infra/actions/runs/77');
  for (const bad of [{ GITHUB_REPOSITORY: undefined }, { GITHUB_REPOSITORY: 'git-malu' }, { GITHUB_RUN_ID: '0' },
    { GITHUB_RUN_ID: '' }, { GITHUB_RUN_ID: 'run-7' }]) {
    assert.throws(() => dispatchingRunUrl(env(bad)), /dispatching/, JSON.stringify(bad));
  }
});
