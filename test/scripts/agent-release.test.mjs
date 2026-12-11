import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CONSUMER_ASSETS, AGENT_RELEASE_ASSET_NAMES, agentArtifactTag, assertAgentRelease,
  assertAgentReleaseBytes, loadAgentImage, validateAgentImage, validateAgentInputs,
} from '../../scripts/lib/agent-release.mjs';
import { validateReleaseInput } from '../../scripts/lib/release-inputs.mjs';

// Issue #415: the consumer side of the agent release. The consumer is stricter
// than the producer: the published asset set must be exactly three, the two
// documents it acts on are strictly validated, and the Service commit is
// build-target provenance rather than a release identity.
const AGENT_COMMIT = 'b'.repeat(40);
const SERVICE_COMMIT = 'd'.repeat(40);
const TAG = agentArtifactTag(AGENT_COMMIT);
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;

const validImage = (overrides = {}) => ({
  schema_version: 1,
  record_type: 'anywear_agent_image',
  repository: 'anywear-agent',
  repository_uri: '650880818323.dkr.ecr.ap-east-1.amazonaws.com/anywear-agent',
  tag: TAG,
  digest: IMAGE_DIGEST,
  service_contract: { api_commit: 'c'.repeat(40), client_version: 13 },
  service_source: { service_commit: SERVICE_COMMIT },
  ...overrides,
});

const releasedAsset = (name) => ({ name, state: 'uploaded', size: 42,
  digest: `sha256:${(name === 'agent-image.json' ? '1' : name === 'agent-schema.json' ? '2' : '3').repeat(64)}` });
const release = (assets = AGENT_RELEASE_ASSET_NAMES.map(releasedAsset)) => ({
  id: 7, tag_name: TAG, draft: false, immutable: true, assets,
});

const env = (overrides = {}) => ({ INFRA_OPERATION: 'deploy-agent', AGENT_ARTIFACT_TAG: TAG,
  AGENT_COMMIT, SERVICE_COMMIT, ...overrides });

test('the agent release has exactly three asset names and consumes only two', () => {
  assert.deepEqual([...AGENT_RELEASE_ASSET_NAMES],
    ['agent-image-build.json', 'agent-image.json', 'agent-schema.json']);
  assert.deepEqual([...AGENT_CONSUMER_ASSETS], ['agent-image.json', 'agent-schema.json']);
  assert.equal(AGENT_RELEASE_ASSET_NAMES.length, 3);
  assert.equal(new Set(AGENT_RELEASE_ASSET_NAMES).size, 3);
  assert.ok(Object.isFrozen(AGENT_RELEASE_ASSET_NAMES));
});

test('the agent identity inputs are the tag, the agent commit and the Service provenance', () => {
  const inputs = validateAgentInputs(env());
  assert.deepEqual(inputs, { agentArtifactTag: TAG, agentCommit: AGENT_COMMIT, serviceCommit: SERVICE_COMMIT });
  assert.ok(Object.isFrozen(inputs));
  // Issue #463: the same sealed identity is admitted for the one-run diagnostic.
  assert.deepEqual(validateAgentInputs(env({ INFRA_OPERATION: 'read-agent-run' })), inputs);
  // A tag that does not name the commit is refused before any credential.
  assert.throws(() => validateAgentInputs(env({ AGENT_ARTIFACT_TAG: agentArtifactTag('e'.repeat(40)) })),
    /does not name agent-artifacts-/);
  assert.throws(() => validateAgentInputs(env({ AGENT_ARTIFACT_TAG: 'agent-artifacts-abc' })), /Invalid agent_artifact_tag/);
  assert.throws(() => validateAgentInputs(env({ AGENT_COMMIT: 'not-a-sha' })), /Invalid agent_commit/);
  assert.throws(() => validateAgentInputs(env({ SERVICE_COMMIT: '' })), /Invalid deploy-agent service_commit/);
  // Every other operation refuses an agent identity.
  assert.equal(validateAgentInputs(env({ INFRA_OPERATION: 'migrate', AGENT_ARTIFACT_TAG: '', AGENT_COMMIT: '' })), null);
  for (const operation of ['deploy-runtime', 'publish-client', 'read-agent-run-missing']) {
    assert.throws(() => validateAgentInputs(env({ INFRA_OPERATION: operation })),
      /Only deploy-agent and read-agent-run take an agent artifact identity/, operation);
  }
  // A `service_artifact_tag` is refused for deploy-agent, and the Service release
  // identity is still required for the four operations that take one.
  assert.throws(() => validateReleaseInput({ ...env(), SERVICE_ARTIFACT_TAG: `service-artifacts-${SERVICE_COMMIT}` }),
    /accepts no service_artifact_tag/);
  assert.equal(validateReleaseInput({ ...env(), SERVICE_ARTIFACT_TAG: '' }), null);
});

test('the release must publish exactly the three names, immutable and uploaded', () => {
  assert.deepEqual(assertAgentRelease(release(), TAG).assets, {
    'agent-image-build.json': releasedAsset('agent-image-build.json').digest,
    'agent-image.json': releasedAsset('agent-image.json').digest,
    'agent-schema.json': releasedAsset('agent-schema.json').digest,
  });
  // A missing name and an extra name are both refused by name.
  for (const assets of [
    AGENT_RELEASE_ASSET_NAMES.slice(1).map(releasedAsset),
    [...AGENT_RELEASE_ASSET_NAMES, 'agent-extra.json'].map(releasedAsset),
    [...AGENT_RELEASE_ASSET_NAMES, 'agent-image.json'].map(releasedAsset),
  ]) {
    assert.throws(() => assertAgentRelease(release(assets), TAG), /publishes \[|duplicates/);
  }
  for (const [field, value, pattern] of [
    ['draft', true, /is a draft/],
    ['immutable', false, /is not immutable/],
    ['tag_name', 'agent-artifacts-' + 'f'.repeat(40), /names/],
  ]) {
    assert.throws(() => assertAgentRelease({ ...release(), [field]: value }, TAG), pattern);
  }
  const notUploaded = AGENT_RELEASE_ASSET_NAMES.map(releasedAsset);
  notUploaded[0] = { ...notUploaded[0], state: 'starter' };
  assert.throws(() => assertAgentRelease(release(notUploaded), TAG), /not uploaded/);
  const empty = AGENT_RELEASE_ASSET_NAMES.map(releasedAsset);
  empty[0] = { ...empty[0], size: 0 };
  assert.throws(() => assertAgentRelease(release(empty), TAG), /is empty/);
  const undigested = AGENT_RELEASE_ASSET_NAMES.map(releasedAsset);
  undigested[0] = { ...undigested[0], digest: 'md5:abc' };
  assert.throws(() => assertAgentRelease(release(undigested), TAG), /Invalid AnyWear-Agent release asset/);
});

test('the image declaration is validated member by member', () => {
  assert.deepEqual(validateAgentImage(validImage()), validImage());
  for (const [overrides, pattern] of [
    [{ schema_version: 2 }, /Unknown agent-image\.json schema/],
    [{ record_type: 'anywear_service_image' }, /Unknown agent-image\.json schema/],
    [{ repository: 'beta-anywear-service' }, /names repository/],
    [{ repository_uri: 'https://example.test/anywear-agent' }, /Invalid agent image repository URI/],
    [{ tag: 'service-artifacts-' + 'b'.repeat(40) }, /Invalid agent image tag/],
    [{ digest: 'sha256:abc' }, /Invalid agent image digest/],
    [{ service_contract: { api_commit: 'c'.repeat(40) } }, /Invalid agent image service contract fields/],
    [{ service_contract: { api_commit: 'c'.repeat(40), client_version: 1.5 } }, /Invalid agent image service contract client version/],
    [{ service_contract: { api_commit: 'c'.repeat(40), client_version: -1 } }, /Invalid agent image service contract client version/],
    [{ service_source: { service_commit: 'd'.repeat(39) } }, /Invalid agent image service source commit/],
    [{ extra: true }, /Invalid agent image asset fields/],
  ]) {
    assert.throws(() => validateAgentImage(validImage(overrides)), pattern);
  }
  // `client_version: 0` is a *shape-valid* declaration so the pair rule refuses it
  // as a real comparison; a malformed value never reaches the pair rule.
  assert.equal(validateAgentImage(validImage({ service_contract: { api_commit: 'c'.repeat(40), client_version: 0 } }))
    .service_contract.client_version, 0);
});

test('the travelled bytes are proven against the published digests', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-release-'));
  try {
    const bytes = { 'agent-image.json': Buffer.from(JSON.stringify(validImage())), 'agent-schema.json': Buffer.from('{}') };
    const { createHash } = await import('node:crypto');
    const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
    for (const [name, value] of Object.entries(bytes)) await writeFile(path.join(directory, name), value);
    const assets = { 'agent-image.json': digest(bytes['agent-image.json']),
      'agent-schema.json': digest(bytes['agent-schema.json']) };
    assert.deepEqual(await assertAgentReleaseBytes(assets, directory), assets);
    assert.equal((await loadAgentImage(directory)).asset.repository, 'anywear-agent');
    await assert.rejects(assertAgentReleaseBytes({ ...assets, 'agent-image.json': `sha256:${'0'.repeat(64)}` }, directory),
      /differs from its published digest/);
    await assert.rejects(assertAgentReleaseBytes({ ...assets, 'agent-image-build.json': digest('x') }, directory),
      /travelled agent release assets/);
    await assert.rejects(assertAgentReleaseBytes({ 'agent-image.json': assets['agent-image.json'] }, directory),
      /travelled agent release assets/);
    await assert.rejects(loadAgentImage(path.join(directory, 'missing')), /is missing/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
