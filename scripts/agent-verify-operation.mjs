import { appendFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateOperationInputs } from './runtime-operation.mjs';
import {
  AGENT_SELECTED_DIRECTORY, downloadAgentRelease, loadAgentImage, validateAgentInputs,
} from './lib/agent-release.mjs';
import { loadAgentSchemaAsset } from './lib/schema-asset.mjs';
import { parseJson } from './lib/json-contract.mjs';
import { SERVICE_REPOSITORY } from './lib/deployment-contract.mjs';
import { AGENT_REPOSITORY } from '../lib/contracts.mjs';
import {
  AGENT_CHAT_TYPES_PATH, assertAgentChatContractSource, assertAgentSchemaVersion, assertServiceGlobalFloor,
} from './lib/checkpoint-memory.mjs';

// The `verify` job's half of `deploy-agent` (Issue #415).
//
// This job holds no OIDC identity and no AWS credential. It proves the immutable
// AnyWear-Agent release and downloads the two documents the operation acts on, and
// then — in the same read-only session, with the same token — replays the sealed
// `service_contract` against the Service revision the artifact declares:
//
//   * the `api` gitlink that revision pins, and
//   * the anchored `MINIMUM_CLIENT_VERSION` line it carries.
//
// That replay is what makes `service_commit` provenance the producer proved rather
// than a value the consumer trusts. It never compares `service_commit` with the
// live Service commit — that comparison would forbid an agent rollback after any
// unrelated Service merge, and it is exactly what the design's third decision
// refuses.
//
// One token covers two repositories because this read only proves, downloads and
// replays; the deploy job's second `contents` read is a different job and a
// different token, because only the deploy job knows the live Service commit.
const execute = promisify(execFile);
const MINIMUM_CLIENT_VERSION = /^export const MINIMUM_CLIENT_VERSION: number = (0|[1-9][0-9]*);$/m;
const MAX_RELEASE_ASSETS_BYTES = 2048;

const env = process.env;
validateOperationInputs(env);
const inputs = validateAgentInputs(env);
if (!inputs) throw new Error('agent-verify-operation.mjs runs only for deploy-agent');
if (typeof env.GH_TOKEN !== 'string' || !env.GH_TOKEN) {
  throw new Error('The verify job requires a read-only AnyWear-Agent/AnyWear-Service token');
}

async function github(endpoint, token) {
  if (typeof endpoint !== 'string' || !/^repos\/anywear-ai\/AnyWear-(Agent|Service)\/(contents|git|releases)\//.test(endpoint)) {
    throw new Error('The verify job reads only the reviewed agent and Service trees');
  }
  const result = await execute('gh', ['api', endpoint], {
    env: { ...process.env, GH_TOKEN: token, GH_TELEMETRY: 'disabled' },
    timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  });
  return parseJson(result.stdout);
}

/** Decode one `contents` API file entry; a blob is base64 wrapped at 60 columns. */
function decodeContents(entry, label) {
  if (entry?.type !== 'file' || entry.encoding !== 'base64' || typeof entry.content !== 'string') {
    throw new Error(`The ${label} is not a readable text file at the declared revision`);
  }
  return Buffer.from(entry.content.replace(/\s+/g, ''), 'base64').toString('utf8');
}

const { assets } = await downloadAgentRelease({ ...inputs, token: env.GH_TOKEN, directory: AGENT_SELECTED_DIRECTORY });
// Strict content: the image declaration and the schema boundary, before the bytes
// travel to the deploy job. A malformed document refuses here, without a credential.
const image = (await loadAgentImage(AGENT_SELECTED_DIRECTORY)).asset;
// Issue #559: this strictly validates the Agent-owned `checkpointer` declaration
// too (saver package/version, schema, official tables/rows, setup entrypoint,
// lock, roles and readiness). A #554/v7 artifact without it refuses here, before
// any credential or AWS call.
const agentSchema = (await loadAgentSchemaAsset(AGENT_SELECTED_DIRECTORY)).asset;
assertAgentSchemaVersion(agentSchema.current_version);
// Issue #559: `/chat/health.minimum_client_version` is the Service global floor
// (the sealed service_contract.client_version; 27), not the Agent chat floor.
// Replay the actual compiled chat floor and capability declarations from the
// Agent source at the immutable agent commit: `src/chat/types.ts` is the chat
// floor source (`/chat/capabilities` advertises it to authenticated callers).
const agentChatTypes = decodeContents(
  await github(`repos/${AGENT_REPOSITORY}/contents/${AGENT_CHAT_TYPES_PATH}?ref=${inputs.agentCommit}`, env.GH_TOKEN),
  `AnyWear-Agent ${AGENT_CHAT_TYPES_PATH}`);
const agentChatContract = assertAgentChatContractSource(agentChatTypes);
if (image.tag !== inputs.agentArtifactTag) {
  throw new Error(`agent-image.json names tag ${image.tag}, not the dispatched ${inputs.agentArtifactTag}`);
}
if (image.service_source.service_commit !== inputs.serviceCommit) {
  throw new Error(`agent-image.json was sealed against Service ${image.service_source.service_commit}, not the dispatched ${inputs.serviceCommit}`);
}
// The replay on the declared Service revision.
const apiEntry = await github(`repos/${SERVICE_REPOSITORY}/contents/api?ref=${inputs.serviceCommit}`, env.GH_TOKEN);
if (apiEntry?.type !== 'submodule' || typeof apiEntry.sha !== 'string') {
  throw new Error(`The Service revision ${inputs.serviceCommit} does not pin an api submodule gitlink`);
}
const versions = decodeContents(
  await github(`repos/${SERVICE_REPOSITORY}/contents/src/compatibility/client-versions.ts?ref=${inputs.serviceCommit}`, env.GH_TOKEN),
  'Service src/compatibility/client-versions.ts');
const match = MINIMUM_CLIENT_VERSION.exec(versions);
if (!match) {
  throw new Error(`The Service revision ${inputs.serviceCommit} carries no anchored MINIMUM_CLIENT_VERSION line`);
}
const replayedVersion = Number(match[1]);
// Issue #559 candidate tuple: Service global compiled floor 27 refuses the old 26.
assertServiceGlobalFloor(replayedVersion);
if (image.service_contract.api_commit !== apiEntry.sha) {
  throw new Error(`agent-image.json declares api_commit ${image.service_contract.api_commit}, `
    + `but Service ${inputs.serviceCommit} pins ${apiEntry.sha}`);
}
if (image.service_contract.client_version !== replayedVersion) {
  throw new Error(`agent-image.json declares client_version ${image.service_contract.client_version}, `
    + `but Service ${inputs.serviceCommit} carries ${replayedVersion}`);
}
for (const name of ['agent-image.json', 'agent-schema.json']) {
  if (typeof assets[name] !== 'string') throw new Error(`The agent release published no digest for ${name}`);
}
const encoded = JSON.stringify({ 'agent-image.json': assets['agent-image.json'], 'agent-schema.json': assets['agent-schema.json'] });
if (Buffer.byteLength(encoded, 'utf8') > MAX_RELEASE_ASSETS_BYTES) {
  throw new Error(`The agent release digest set is larger than ${MAX_RELEASE_ASSETS_BYTES} bytes`);
}
if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `agent_assets=${encoded}\n`);
process.stdout.write(`Verified ${inputs.agentArtifactTag}@${inputs.agentCommit} against Service ${inputs.serviceCommit}: `
  + `api ${apiEntry.sha}, Service global floor ${replayedVersion}, Agent chat floor ${agentChatContract.chat_min_client_version} (from ${AGENT_CHAT_TYPES_PATH}); `
  + `published agent-image.json ${assets['agent-image.json']}, agent-schema.json ${assets['agent-schema.json']}\n`);
