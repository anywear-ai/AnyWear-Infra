import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENT_REPOSITORY } from '../../lib/contracts.mjs';
import { parseJson, sha256, exact, matches, integer, DIGEST, SHA } from './json-contract.mjs';

// The consumer side of the second sealed artifact identity (Issue #415).
//
// `AnyWear-Agent` publishes one immutable release `agent-artifacts-<agent_commit>`
// carrying exactly three assets. The consumer is stricter than the producer: it
// requires the published name set to be exactly the three, because any extra asset
// means the sealing path changed and that is a change a person must read. It
// downloads only the two documents it acts on — the deployed contract declaration
// and the schema boundary — and never the producer's build record.
const execute = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');

export const AGENT_RELEASE_ASSET_NAMES = Object.freeze([
  'agent-image-build.json', 'agent-image.json', 'agent-schema.json']);
// The two documents `deploy-agent` acts on. `agent-image-build.json` is the
// producer's own provenance record; a consumer that downloaded it would become a
// second reader of a fact it never uses.
export const AGENT_CONSUMER_ASSETS = Object.freeze(['agent-image.json', 'agent-schema.json']);
export const AGENT_SELECTED_DIRECTORY = path.join(root, '.agent-artifacts', 'selected');
export const AGENT_IMAGE_REPOSITORY = 'anywear-agent';
export const AGENT_ARTIFACT_TAG = /^agent-artifacts-[a-f0-9]{40}$/;
const AGENT_IMAGE_RECORD_TYPE = 'anywear_agent_image';
const AGENT_IMAGE_SCHEMA_VERSION = 1;
const REPOSITORY_URI = /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/anywear-agent$/;
const SERVICE_CONTRACT_FIELDS = Object.freeze(['api_commit', 'client_version']);
const SERVICE_SOURCE_FIELDS = Object.freeze(['service_commit']);
const AGENT_IMAGE_FIELDS = Object.freeze(['schema_version', 'record_type', 'repository', 'repository_uri',
  'tag', 'digest', 'service_contract', 'service_source']);

/** `agentArtifactTag(commit)` -> `agent-artifacts-<commit>`. */
export function agentArtifactTag(agentCommit) {
  return `agent-artifacts-${matches(agentCommit, SHA, 'agent commit')}`;
}

/**
 * Validate the agent artifact identity's three inputs.
 *
 * Two operations take it: `deploy-agent` deploys the sealed agent image, and since
 * #463 `read-agent-run` launches its read-only run-evidence probe from the same
 * sealed release. `agent_artifact_tag` must name
 * `agent-artifacts-<agent_commit>`; `service_commit` is the build-target
 * provenance the sealed artifact declares (never compared with the live Service
 * commit); a `service_artifact_tag` is refused by `validateReleaseInput` before
 * this runs. Every other operation refuses an agent identity, so an agent release
 * cannot ride a Service operation.
 */
export function validateAgentInputs(env = process.env, operation = env.INFRA_OPERATION) {
  const tag = env.AGENT_ARTIFACT_TAG ?? '';
  const agentCommit = env.AGENT_COMMIT ?? '';
  if (operation !== 'deploy-agent' && operation !== 'read-agent-run') {
    if (tag || agentCommit) {
      throw new Error(`Only deploy-agent and read-agent-run take an agent artifact identity; ${operation} accepts no agent_artifact_tag or agent_commit`);
    }
    return null;
  }
  matches(tag, AGENT_ARTIFACT_TAG, 'agent_artifact_tag');
  matches(agentCommit, SHA, 'agent_commit');
  const expectedTag = agentArtifactTag(agentCommit);
  if (tag !== expectedTag) {
    throw new Error(`agent_artifact_tag ${tag} does not name ${expectedTag}: the tag and agent_commit must identify one release`);
  }
  // `service_commit` is the Service revision the artifact was sealed against. It
  // is a shape check only: it is replayed in the verify job and never compared
  // with the live Service commit, so a Service merge that touches neither the `api`
  // gitlink nor the floor does not invalidate the artifact.
  const serviceCommit = matches(env.SERVICE_COMMIT ?? '', SHA, 'deploy-agent service_commit');
  return Object.freeze({ agentArtifactTag: tag, agentCommit, serviceCommit });
}

/**
 * Require the immutable release to publish exactly the three agent assets, each
 * uploaded with a positive size and a `sha256:` digest. Returns the published
 * digest map keyed by asset name.
 */
export function assertAgentRelease(release, releaseTag) {
  if (!release || typeof release !== 'object' || Array.isArray(release)) throw new Error('Invalid AnyWear-Agent release response');
  integer(release.id, 'agent release ID');
  if (release.tag_name !== releaseTag) throw new Error(`AnyWear-Agent release response names ${release.tag_name}, not ${releaseTag}`);
  if (release.draft !== false) throw new Error(`AnyWear-Agent release ${releaseTag} is a draft`);
  if (release.immutable !== true) throw new Error(`AnyWear-Agent release ${releaseTag} is not immutable`);
  if (!Array.isArray(release.assets)) throw new Error('AnyWear-Agent release response carries no assets');
  const published = new Map();
  for (const asset of release.assets) {
    if (!asset || typeof asset.name !== 'string') throw new Error('AnyWear-Agent release carries a malformed asset');
    const entries = published.get(asset.name) ?? [];
    entries.push(asset);
    published.set(asset.name, entries);
  }
  const observed = [...published.keys()].sort();
  const expected = [...AGENT_RELEASE_ASSET_NAMES].sort();
  if (observed.join(',') !== expected.join(',')) {
    throw new Error(`AnyWear-Agent release ${releaseTag} publishes [${observed.join(', ') || 'no assets'}], `
      + `not exactly [${expected.join(', ')}]`);
  }
  const assets = {};
  for (const name of AGENT_RELEASE_ASSET_NAMES) {
    const entries = published.get(name);
    if (entries.length !== 1) throw new Error(`AnyWear-Agent release ${releaseTag} duplicates ${name}`);
    const [asset] = entries;
    if (asset.state !== 'uploaded') throw new Error(`AnyWear-Agent release asset ${name} is ${asset.state ?? 'unstated'}, not uploaded`);
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) throw new Error(`AnyWear-Agent release asset ${name} is empty`);
    matches(asset.digest, DIGEST, `AnyWear-Agent release asset ${name} digest`);
    assets[name] = asset.digest;
  }
  return { id: release.id, assets };
}

const releaseApiPath = releaseTag => `repos/${AGENT_REPOSITORY}/releases/tags/${encodeURIComponent(releaseTag)}`;
const tagRefApiPath = releaseTag => `repos/${AGENT_REPOSITORY}/git/ref/tags/${encodeURIComponent(releaseTag)}`;
const tagApiPath = sha => `repos/${AGENT_REPOSITORY}/git/tags/${sha}`;

/** Resolve the release tag to the commit it names; annotated tags are dereferenced. */
export async function resolveAgentTagCommit(releaseTag, api) {
  const response = await api(tagRefApiPath(releaseTag));
  const refs = Array.isArray(response) ? response : [response];
  if (refs.length !== 1 || refs[0]?.ref !== `refs/tags/${releaseTag}`) {
    throw new Error(`AnyWear-Agent tag ${releaseTag} did not resolve to exactly one tag ref`);
  }
  let target = refs[0].object;
  for (let depth = 0; target?.type === 'tag'; depth++) {
    if (depth >= 4) throw new Error(`AnyWear-Agent tag ${releaseTag} is an annotated-tag chain deeper than 4`);
    matches(target.sha, SHA, `AnyWear-Agent tag ${releaseTag} object`);
    target = (await api(tagApiPath(target.sha))).object;
  }
  if (target?.type !== 'commit') throw new Error(`AnyWear-Agent tag ${releaseTag} does not resolve to a commit`);
  return matches(target.sha, SHA, `AnyWear-Agent tag ${releaseTag} commit`);
}

/**
 * Prove the agent release over the REST API and download the two consumed
 * documents. Only the names this consumer acts on travel to the deploy job.
 */
export async function downloadAgentRelease({ agentArtifactTag: releaseTag, agentCommit, directory = AGENT_SELECTED_DIRECTORY,
  token, run = execute } = {}) {
  if (typeof token !== 'string' || !token) throw new Error('A read-only AnyWear-Agent token is required to read the agent release');
  matches(releaseTag, AGENT_ARTIFACT_TAG, 'agent artifact tag');
  matches(agentCommit, SHA, 'agent commit');
  await mkdir(directory, { recursive: true });
  const env = { ...process.env, GH_TOKEN: token, GH_TELEMETRY: 'disabled' };
  const api = async endpoint => parseJson((await run('gh', ['api', endpoint],
    { env, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 })).stdout);
  const { id, assets } = assertAgentRelease(await api(releaseApiPath(releaseTag)), releaseTag);
  const sourceSha = await resolveAgentTagCommit(releaseTag, api);
  if (sourceSha !== agentCommit) {
    throw new Error(`AnyWear-Agent tag ${releaseTag} resolves to ${sourceSha}, not the reviewed commit ${agentCommit}`);
  }
  await run('gh', ['release', 'download', releaseTag, '--repo', AGENT_REPOSITORY, '--dir', directory, '--clobber',
    ...[...AGENT_CONSUMER_ASSETS].flatMap(name => ['--pattern', name])], { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
  return { release: { id, tag: releaseTag, source_sha: sourceSha }, assets };
}

/**
 * Strictly validate one `agent-image.json` document.
 *
 * The published contract is exact: the two `service_contract` values and the one
 * `service_source.service_commit` are the sealed declarations, and a shape the
 * producer does not state refuses instead of being guessed. `client_version` is a
 * non-negative integer here on purpose: `0` and a missing floor must fail the pair
 * rule as a real comparison, never pass as a default.
 */
export function validateAgentImage(asset) {
  exact(asset, AGENT_IMAGE_FIELDS, 'agent image asset');
  if (asset.schema_version !== AGENT_IMAGE_SCHEMA_VERSION || asset.record_type !== AGENT_IMAGE_RECORD_TYPE) {
    throw new Error('Unknown agent-image.json schema; an unknown asset version is never guessed');
  }
  if (asset.repository !== AGENT_IMAGE_REPOSITORY) {
    throw new Error(`agent-image.json names repository ${asset.repository}, not ${AGENT_IMAGE_REPOSITORY}`);
  }
  matches(asset.repository_uri, REPOSITORY_URI, 'agent image repository URI');
  matches(asset.tag, AGENT_ARTIFACT_TAG, 'agent image tag');
  matches(asset.digest, DIGEST, 'agent image digest');
  exact(asset.service_contract, SERVICE_CONTRACT_FIELDS, 'agent image service contract');
  matches(asset.service_contract.api_commit, SHA, 'agent image service contract api commit');
  integer(asset.service_contract.client_version, 'agent image service contract client version', 0);
  exact(asset.service_source, SERVICE_SOURCE_FIELDS, 'agent image service source');
  matches(asset.service_source.service_commit, SHA, 'agent image service source commit');
  return asset;
}

/** Read and strictly validate `<directory>/agent-image.json`. */
export async function loadAgentImage(directory = AGENT_SELECTED_DIRECTORY) {
  const file = path.join(directory, 'agent-image.json');
  let bytes;
  try { bytes = await readFile(file); }
  catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`The travelled agent-image.json is missing from ${directory}`);
    throw error;
  }
  if (!bytes.length) throw new Error('The travelled agent-image.json is empty');
  return { asset: validateAgentImage(parseJson(bytes)), bytes, sha256: sha256(bytes) };
}

/**
 * Deploy-side proof of the travelled agent bytes, before any credential.
 *
 * The verify job's published digest set must be exactly the two consumed assets,
 * and the directory must hold exactly those files with those digests.
 */
export async function assertAgentReleaseBytes(assets, directory = AGENT_SELECTED_DIRECTORY) {
  exact(assets, [...AGENT_CONSUMER_ASSETS], 'travelled agent release assets');
  for (const name of AGENT_CONSUMER_ASSETS) {
    matches(assets[name], DIGEST, `travelled agent release asset ${name}`);
    let bytes;
    try { bytes = await readFile(path.join(directory, name)); }
    catch (error) {
      if (error?.code === 'ENOENT') throw new Error(`Travelled agent release asset ${name} is missing from ${directory}`);
      throw error;
    }
    if (`sha256:${sha256(bytes)}` !== assets[name]) {
      throw new Error(`Travelled agent release asset ${name} differs from its published digest`);
    }
  }
  return assets;
}
