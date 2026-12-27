import { parseJson, canonicalJson, matches, DIGEST, SHA } from './json-contract.mjs';
import {
  agentRuntimeStackName, AGENT_REPOSITORY, SERVICE_REPOSITORY,
  AGENT_MODEL_DECLARATION, AGENT_MODEL_ENVIRONMENT_NAMES, agentModelEnvironment,
} from '../../lib/contracts.mjs';
import { describeStack, terminalStackStatuses, runtimeStack } from './one-writer.mjs';
import { classifyChangeSet, deployStackRead } from './runtime-deploy.mjs';
import { loadAgentImage, AGENT_IMAGE_REPOSITORY } from './agent-release.mjs';
import { runAgentSchemaGate } from './agent-schema-gate.mjs';
import { assertAgentChatHealth, assertServiceGlobalFloor } from './checkpoint-memory.mjs';
import {
  AGENT_SERVICE_NAME, agentBakeFailureLines, agentBakeFailureSummary, runAgentBakeGate,
} from './agent-bake.mjs';
import {
  DEPLOYMENT_SETTLE_MAX_READS, DEPLOYMENT_SETTLE_POLL_SECONDS, DEPLOYMENT_SETTLE_SECONDS,
  ecsServiceObservation, rolloutVerdict, boundedServiceEvents, refusalEvidence, refusalLine,
  rolloutRefusalMessage, observedAt,
} from './ecs-rollout.mjs';

// `deploy-agent`: one operation for the second sealed-artifact identity (Issue
// #415).
//
// The order is the design's: bytes → identity → pair → bootstrap → schema →
// migrate → change set → settle → health → bake. Every refusal before the first
// mutation leaves Beta unchanged, so a rejected run has no database, no secret
// value and no change set. The operation reads the agent stack, the Runtime stack
// and the Platform stack; it writes the agent stack and the three one-shot task
// definitions it retires itself.
const AGENT_STACK = agentRuntimeStackName('beta');
export const AGENT_RUNTIME_STACK = runtimeStack;
export const AGENT_PLATFORM_STACK = 'AnyWearPlatformStack-beta';
export const AGENT_EGRESS_STACK = 'AnyWearEgressStack-beta';
export const AGENT_CLUSTER = 'beta-anywear';
// The four template parameters a `deploy-agent` passes. The two identity values
// identify the release, the target group is the Runtime stack's output and the
// secret ARN is the Platform-owned container `agent-bootstrap` fills.
export const AGENT_DEPLOY_PARAMETER_KEYS = Object.freeze([
  'AgentImageDigest', 'AgentCommitSha', 'AgentTargetGroupArn', 'AgentDatabaseSecretArn']);
const CHANGE_SET_NAME = /^[A-Za-z][-A-Za-z0-9]{0,127}$/;
const SERVICE_HEALTH_TIMEOUT_MS = 600_000;
const CHAT_HEALTH_TIMEOUT_MS = 600_000;

export function agentChangeSetName(env) {
  const name = `anywear-agent-${env.GITHUB_RUN_ID}`;
  if (!CHANGE_SET_NAME.test(name)) throw new Error('Invalid agent change-set name');
  return name;
}

/** The exact CDK deploy arguments for the agent change set. */
export function agentCdkDeployArguments({ parameters, changeSetName, retentionProtection }) {
  const keys = Object.keys(parameters).sort();
  if (canonicalJson(keys) !== canonicalJson([...AGENT_DEPLOY_PARAMETER_KEYS].sort())) {
    throw new Error('The agent deploy must pass exactly the four reviewed parameters');
  }
  if (!CHANGE_SET_NAME.test(changeSetName ?? '')) throw new Error('Invalid agent change-set name');
  return ['cdk', 'deploy', AGENT_STACK, '--exclusively', '--require-approval', 'never', '--no-execute',
    '--change-set-name', changeSetName,
    '-c', 'deployScope=agent', '-c', 'stage=beta',
    '-c', `ecrImageRetention=${retentionProtection}`,
    '--previous-parameters=false',
    ...AGENT_DEPLOY_PARAMETER_KEYS.flatMap((key) =>
      ['--parameters', `${AGENT_STACK}:${key}=${parameters[key]}`])];
}

const outputOf = (stack, key) => (stack?.Outputs ?? []).find((output) => output.OutputKey === key)?.OutputValue;

// --------------------------------------------------------------------------
// Agent model configuration (Issue #436)
//
// The five model environment values (the four AGENT_MODEL_* names plus
// AGENT_VISION_MODEL_ID, Issue #500) are stage configuration: the stack
// synthesizes them from `AGENT_MODEL_DECLARATION`, so the deploy passes no model
// parameter. The read-back proves the *registered* task definition carries them and
// that the deployed template's task role carries the one model-secret read. No Secrets
// Manager call is made from this session — the key's existence and value are the
// operator's `describe-secret` record and the task's own startup read.

const AGENT_MODEL_SECRET_ACTIONS = Object.freeze([
  'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue']);

// The reviewed model environment is closed: the four AGENT_MODEL_* names plus
// Issue #500's AGENT_VISION_MODEL_ID. A name under either prefix that is not in
// AGENT_MODEL_ENVIRONMENT_NAMES is an unreviewed model setting and refuses the
// read-back.
const AGENT_MODEL_ENVIRONMENT_PREFIXES = Object.freeze(['AGENT_MODEL_', 'AGENT_VISION_']);
const isAgentModelEnvironmentName = (name) =>
  AGENT_MODEL_ENVIRONMENT_PREFIXES.some((prefix) => name.startsWith(prefix));

// Resolve one deployed-template value expression the way the deployed stack does:
// the partition reference resolves to `aws`, and the region/account references are
// concrete because the stack is synthesized for one account and region.
function renderTemplateValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(renderTemplateValue).join('');
  if (value?.['Fn::Join']) {
    const [separator, parts] = value['Fn::Join'];
    if (!Array.isArray(parts)) return JSON.stringify(value);
    return parts.map((part) => {
      if (part?.Ref === 'AWS::Partition') return 'aws';
      if (typeof part === 'string') return part;
      return renderTemplateValue(part);
    }).join(separator);
  }
  if (value?.Ref) return `{Ref:${value.Ref}}`;
  return JSON.stringify(value);
}

function expectedModelEnvironment(expected) {
  const wanted = {};
  for (const name of AGENT_MODEL_ENVIRONMENT_NAMES) {
    const value = expected?.[name];
    if (typeof value !== 'string' || !value) {
      throw new Error(`The expected agent model environment is missing ${name}`);
    }
    wanted[name] = value;
  }
  return wanted;
}

/**
 * Prove the registered agent task definition carries the five reviewed model
 * environment values and no secret injection (Issue #436; Issue #500 adds the
 * vision model id).
 *
 * The environment must name exactly the entries in `AGENT_MODEL_ENVIRONMENT_NAMES`
 * — the four `AGENT_MODEL_*` names plus `AGENT_VISION_MODEL_ID` — each once and
 * with the reviewed value, and the container must declare no `secrets`: the key
 * reaches the task by reference, never as a value.
 */
export function assertAgentModelTaskDefinition(definition, expected) {
  const wanted = expectedModelEnvironment(expected);
  if (!definition || typeof definition !== 'object') {
    throw new Error('The deployed agent task definition is unavailable');
  }
  const containers = definition.containerDefinitions;
  if (!Array.isArray(containers) || containers.length !== 1) {
    throw new Error('The deployed agent task definition must carry exactly one container');
  }
  const container = containers[0];
  const environment = container?.environment;
  if (!Array.isArray(environment)) {
    throw new Error('The deployed agent task definition environment is unavailable');
  }
  if (environment.some((entry) => typeof entry?.name !== 'string')) {
    throw new Error('The deployed agent task definition environment declares an unnamed entry');
  }
  const names = environment.map((entry) => entry.name);
  if (new Set(names).size !== names.length) {
    throw new Error('The deployed agent task definition environment declares a duplicate name');
  }
  const model = new Map();
  for (const entry of environment) {
    if (!isAgentModelEnvironmentName(entry.name)) continue;
    if (!AGENT_MODEL_ENVIRONMENT_NAMES.includes(entry.name)) {
      throw new Error(`The deployed agent task definition carries the unreviewed model environment name ${entry.name}`);
    }
    model.set(entry.name, entry.value);
  }
  for (const name of AGENT_MODEL_ENVIRONMENT_NAMES) {
    if (!model.has(name)) {
      throw new Error(`The deployed agent task definition does not carry ${name}; the model configuration is incomplete (observed ${[...model.keys()].join(', ') || 'no AGENT_MODEL_* entry'})`);
    }
    if (model.get(name) !== wanted[name]) {
      throw new Error(`The deployed agent task definition carries ${name} ${model.get(name)}, not the reviewed ${wanted[name]}`);
    }
  }
  if (container.secrets !== undefined && (!Array.isArray(container.secrets) || container.secrets.length)) {
    throw new Error('The deployed agent task definition must not inject container secrets; the model key reaches the task by reference only');
  }
  return Object.freeze(Object.fromEntries(
    AGENT_MODEL_ENVIRONMENT_NAMES.map((name) => [name, wanted[name]])));
}

// The DSN grant names the Platform-owned container either as the stack's
// `AgentDatabaseSecretArn` parameter (the Original template keeps the reference) or,
// in a resolved template, as the same secret's ARN. Both name one secret.
const AGENT_DATABASE_SECRET_REF = '{Ref:AgentDatabaseSecretArn}';
const AGENT_DATABASE_SECRET_ARN =
  /^arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:\/anywear\/beta\/agent_database(?:-[A-Za-z0-9?]{6})?$/;

function isAgentDatabaseSecret(resource) {
  return resource === AGENT_DATABASE_SECRET_REF || AGENT_DATABASE_SECRET_ARN.test(resource);
}

/**
 * Prove the deployed agent stack's task role carries exactly the two secretsmanager
 * grants — the DSN container and the model reference — with the two reviewed
 * actions on the model secret's `-??????` versions, no third secretsmanager
 * resource, no `kms:` action and nothing naming the stage VLM credential
 * (Issue #436).
 *
 * The criterion is the grants, not CDK's statement packing. `cdk.json` sets
 * `@aws-cdk/aws-iam:minimizePolicies`, so the deployed template merges the two
 * grants into ONE statement holding both resources; a synthesis without the flag
 * keeps them in two statements. Both shapes prove the same two grants, so the proof
 * expands every secretsmanager statement into one grant per resource it covers and
 * judges those.
 *
 * The task role is the one the deployed task definition names, so the proof binds
 * to the role the service actually runs under rather than to a role name.
 */
export function assertAgentModelPolicy(template, expected) {
  const wanted = expectedModelEnvironment(expected);
  const resources = template?.Resources;
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    throw new Error('The deployed agent template has no Resources to prove');
  }
  const definitions = Object.values(resources)
    .filter((resource) => resource?.Type === 'AWS::ECS::TaskDefinition');
  if (definitions.length !== 1) {
    throw new Error(`The deployed agent template must declare exactly one task definition (observed ${definitions.length})`);
  }
  const taskRoleArn = definitions[0]?.Properties?.TaskRoleArn;
  const roleId = Array.isArray(taskRoleArn?.['Fn::GetAtt']) ? taskRoleArn['Fn::GetAtt'][0] : undefined;
  const role = typeof roleId === 'string' ? resources[roleId] : undefined;
  if (!role || role.Type !== 'AWS::IAM::Role') {
    throw new Error('The deployed agent template does not name the task role its task definition runs under');
  }
  const statements = [];
  for (const policy of role.Properties?.Policies ?? []) {
    for (const statement of [policy?.PolicyDocument?.Statement].flat()) {
      if (statement && typeof statement === 'object') statements.push(statement);
    }
  }
  for (const resource of Object.values(resources)) {
    if (resource?.Type !== 'AWS::IAM::Policy') continue;
    const roles = resource.Properties?.Roles;
    if (!Array.isArray(roles)) continue;
    if (!roles.some((entry) => entry?.Ref === roleId || entry === role.Properties?.RoleName)) continue;
    for (const statement of [resource.Properties?.PolicyDocument?.Statement].flat()) {
      if (statement && typeof statement === 'object') statements.push(statement);
    }
  }
  // One statement may carry several resources, so expand each secretsmanager
  // statement into one grant per resource: the (actions, resource) pair an operator
  // reads as "this principal may read that secret".
  const grants = [];
  let secretStatements = 0;
  for (const statement of statements) {
    const actions = [statement.Action].flat();
    const secretsmanagerActions = actions
      .filter((action) => typeof action === 'string' && action.startsWith('secretsmanager:'));
    if (!secretsmanagerActions.length) continue;
    secretStatements += 1;
    const statementResources = [statement.Resource].flat()
      .filter((resource) => resource !== undefined && resource !== null);
    if (!statementResources.length) {
      throw new Error('The deployed agent task role carries a secretsmanager statement without a resource');
    }
    for (const resource of statementResources) {
      grants.push({
        statement, actions, secretsmanagerActions, resource: renderTemplateValue(resource),
      });
    }
  }
  const modelResource = `${wanted.AGENT_MODEL_API_KEY_SECRET_ARN}-??????`;
  const model = grants.filter((grant) => grant.resource === modelResource);
  if (model.length !== 1) {
    throw new Error(`The deployed agent task role must carry exactly one secretsmanager grant on ${modelResource}, observed ${model.length}`);
  }
  if (model[0].statement.Effect !== 'Allow') {
    throw new Error('The deployed agent task role model grant must be an Allow');
  }
  // The model grant's actions are exactly the two reviewed ones. Under
  // minimizePolicies the same statement also carries the DSN resource, so this pins
  // the shared statement to those two actions.
  if (canonicalJson([...model[0].actions].sort()) !== canonicalJson([...AGENT_MODEL_SECRET_ACTIONS])) {
    throw new Error(`The deployed agent task role model grant must carry exactly ${AGENT_MODEL_SECRET_ACTIONS.join(' and ')}, observed ${model[0].actions.join(', ')}`);
  }
  const dsn = grants.filter((grant) => grant !== model[0] && isAgentDatabaseSecret(grant.resource));
  if (dsn.length !== 1) {
    throw new Error(`The deployed agent task role must carry exactly one secretsmanager grant on the /anywear/beta/agent_database secret, observed ${dsn.length}`);
  }
  for (const action of AGENT_MODEL_SECRET_ACTIONS) {
    if (!dsn[0].secretsmanagerActions.includes(action)) {
      throw new Error(`The deployed agent task role DSN grant must carry ${action}`);
    }
  }
  const others = grants.filter((grant) => grant !== model[0] && grant !== dsn[0]);
  if (others.length) {
    throw new Error(`The deployed agent task role must carry no third secretsmanager resource, observed ${others.map((grant) => grant.resource).join(', ')}`);
  }
  for (const statement of statements) {
    for (const action of [statement.Action].flat()) {
      if (typeof action === 'string' && action.startsWith('kms:')) {
        throw new Error('The deployed agent task role must carry no KMS action; the reviewed secret uses the AWS-managed key');
      }
    }
  }
  if (/vlm/i.test(canonicalJson(statements))) {
    throw new Error('The deployed agent task role must not name the stage VLM credential');
  }
  return Object.freeze({ grants: grants.length, statements: secretStatements, resource: modelResource });
}

// --------------------------------------------------------------------------
// Agent Cognito configuration (Issue #439)
//
// The two identifiers are stage-base values the Platform stack publishes, not
// release identity and not credentials: the same pair the API task already carries
// under the same two spellings. The deploy reads them under the existing runtime
// session before the first mutation, so a stage that cannot publish the identity is
// refused while Beta is still unchanged, and compares them with the settled task
// definition after the settle. No Secrets Manager call is made: these are
// identifiers, so the container's `secrets` block stays empty.

export const AGENT_COGNITO_PARAMETERS = Object.freeze([
  Object.freeze({ name: 'COGNITO_USER_POOL_ID', parameter: '/anywear/beta/cognito_user_pool_id' }),
  Object.freeze({ name: 'COGNITO_CLIENT_ID', parameter: '/anywear/beta/cognito_client_id' }),
]);
export const AGENT_COGNITO_ENVIRONMENT_NAMES = Object.freeze(
  AGENT_COGNITO_PARAMETERS.map((row) => row.name));

// The verifier derives its JWKS host from the pool id's `<region>_` prefix, so a
// malformed id fails every verification silently instead of loudly: the published
// value must look like a Cognito user pool id, not merely be non-empty.
const COGNITO_USER_POOL_ID = /^[a-z]{2}(?:-[a-z]+)+-\d+_[A-Za-z0-9]+$/;

/**
 * Read the two published Cognito identifiers before the first mutation.
 *
 * Absent, empty, whitespace-padded and malformed values are refused by name:
 * CloudFormation would otherwise fail the stack update at SSM resolution, after
 * `agent-bootstrap` and `agent-migrate` had already changed Beta. The same pair is
 * what the post-settle read-back compares the registered task definition against.
 */
export async function readAgentCognitoParameters(io) {
  const wanted = {};
  for (const { name, parameter } of AGENT_COGNITO_PARAMETERS) {
    const observed = (await io.aws(['ssm', 'get-parameter', '--name', parameter]))?.Parameter?.Value;
    if (typeof observed !== 'string' || observed === '') {
      throw new Error(`deploy-agent requires the stage parameter ${parameter}; it is absent or empty`);
    }
    if (observed !== observed.trim()) {
      throw new Error(`deploy-agent requires the stage parameter ${parameter} without surrounding whitespace; observed ${JSON.stringify(observed)}`);
    }
    if (name === 'COGNITO_USER_POOL_ID' && !COGNITO_USER_POOL_ID.test(observed)) {
      throw new Error(`deploy-agent requires a Cognito user pool id of the form <region>_<id> at ${parameter}; observed ${JSON.stringify(observed)}`);
    }
    wanted[name] = observed;
  }
  return Object.freeze(wanted);
}

/**
 * Prove the registered agent task definition carries the two Cognito identifiers
 * with the published values and no secret injection (Issue #439).
 *
 * Both names must appear exactly once, with the value read before the mutation, and
 * the container must declare no `secrets`: the identifiers are configuration, never
 * credentials.
 */
export function assertAgentCognitoTaskDefinition(definition, expected) {
  if (!definition || typeof definition !== 'object') {
    throw new Error('The deployed agent task definition is unavailable');
  }
  const containers = definition.containerDefinitions;
  if (!Array.isArray(containers) || containers.length !== 1) {
    throw new Error('The deployed agent task definition must carry exactly one container');
  }
  const container = containers[0];
  const environment = container?.environment;
  if (!Array.isArray(environment)) {
    throw new Error('The deployed agent task definition environment is unavailable');
  }
  if (environment.some((entry) => typeof entry?.name !== 'string')) {
    throw new Error('The deployed agent task definition environment declares an unnamed entry');
  }
  const names = environment.map((entry) => entry.name);
  if (new Set(names).size !== names.length) {
    throw new Error('The deployed agent task definition environment declares a duplicate name');
  }
  const observed = new Map();
  for (const entry of environment) {
    if (!AGENT_COGNITO_ENVIRONMENT_NAMES.includes(entry.name)) continue;
    observed.set(entry.name, entry.value);
  }
  const wanted = {};
  for (const name of AGENT_COGNITO_ENVIRONMENT_NAMES) {
    if (!observed.has(name)) {
      throw new Error(`The deployed agent task definition does not carry ${name}; the Cognito configuration is incomplete (observed ${[...observed.keys()].join(', ') || 'no COGNITO_* entry'})`);
    }
    if (observed.get(name) !== expected?.[name]) {
      throw new Error(`The deployed agent task definition carries ${name} ${observed.get(name)}, not the published ${expected?.[name]}`);
    }
    wanted[name] = observed.get(name);
  }
  if (container.secrets !== undefined && (!Array.isArray(container.secrets) || container.secrets.length)) {
    throw new Error('The deployed agent task definition must not inject container secrets; the Cognito identifiers are not credentials');
  }
  return Object.freeze(wanted);
}

/**
 * Prove the deployed template carries the two identifiers as parameter references
 * (Issue #439).
 *
 * Each container environment value must be a `Ref` to a template parameter whose
 * `Type` is `AWS::SSM::Parameter::Value<String>` and whose `Default` is the exact
 * `/anywear/beta/cognito_*` path the Platform stack publishes. A literal value, a
 * different path, a different type or a non-empty `Secrets` block is refused.
 */
export function assertAgentCognitoTemplate(template) {
  const resources = template?.Resources;
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    throw new Error('The deployed agent template has no Resources to prove');
  }
  const definitions = Object.values(resources)
    .filter((resource) => resource?.Type === 'AWS::ECS::TaskDefinition');
  if (definitions.length !== 1) {
    throw new Error(`The deployed agent template must declare exactly one task definition (observed ${definitions.length})`);
  }
  const containers = definitions[0]?.Properties?.ContainerDefinitions;
  if (!Array.isArray(containers) || containers.length !== 1) {
    throw new Error('The deployed agent template must declare exactly one container');
  }
  const container = containers[0];
  const environment = container?.Environment;
  if (!Array.isArray(environment)) {
    throw new Error('The deployed agent template container environment is unavailable');
  }
  const parameters = template.Parameters ?? {};
  const proven = {};
  for (const { name, parameter } of AGENT_COGNITO_PARAMETERS) {
    const entries = environment.filter((entry) => entry?.Name === name);
    if (entries.length !== 1) {
      throw new Error(`The deployed agent template must carry ${name} exactly once in the container environment (observed ${entries.length})`);
    }
    const logicalId = entries[0]?.Value?.Ref;
    if (typeof logicalId !== 'string') {
      throw new Error(`The deployed agent template carries a literal value for ${name}; it must resolve from ${parameter}`);
    }
    const declared = parameters[logicalId];
    if (!declared || typeof declared !== 'object') {
      throw new Error(`The deployed agent template carries ${name} as a Ref to the undeclared parameter ${logicalId}`);
    }
    if (declared.Type !== 'AWS::SSM::Parameter::Value<String>') {
      throw new Error(`The deployed agent template parameter ${logicalId} for ${name} has type ${declared.Type}, not AWS::SSM::Parameter::Value<String>`);
    }
    if (declared.Default !== parameter) {
      throw new Error(`The deployed agent template parameter ${logicalId} for ${name} resolves from ${declared.Default}, not ${parameter}`);
    }
    proven[name] = parameter;
  }
  if (container.Secrets !== undefined && (!Array.isArray(container.Secrets) || container.Secrets.length)) {
    throw new Error('The deployed agent template must not declare container secrets; the Cognito identifiers are not credentials');
  }
  return Object.freeze(proven);
}

/** Resolve the agent image digest for one immutable tag; a missing or ambiguous tag fails closed. */
export async function resolveAgentImageDigest(io, tag, expectedDigest) {
  const { imageDetails } = await io.aws(['ecr', 'describe-images', '--repository-name', AGENT_IMAGE_REPOSITORY,
    '--image-ids', `imageTag=${tag}`]);
  if (!Array.isArray(imageDetails) || imageDetails.length !== 1) {
    throw new Error(`The immutable agent ECR tag ${tag} does not resolve to exactly one image`);
  }
  const [image] = imageDetails;
  if (!Array.isArray(image.imageTags) || !image.imageTags.includes(tag)) {
    throw new Error(`The immutable agent ECR tag ${tag} does not name the resolved image`);
  }
  const digest = matches(image.imageDigest, DIGEST, `agent ECR tag ${tag} image digest`);
  if (digest !== expectedDigest) {
    throw new Error(`The agent ECR tag ${tag} resolves to ${digest}, but agent-image.json declares ${expectedDigest}`);
  }
  return digest;
}

// The two pair rules and their four fixes. Both values are printed on each side,
// so a refusal is reproducible without a second read; this runs before
// `agent-bootstrap` and before any change set.
export const AGENT_PAIR_FIXES = Object.freeze({
  api_commit: Object.freeze([
    `fix A: move AnyWear-Agent's api pointer and service-pin.json to ${'<live api gitlink>'} and reseal agent-artifacts-<agent commit>`,
    'fix B: deploy AnyWear-Service to the revision pinning the agent-declared api commit (one deploy-runtime), then dispatch deploy-agent again',
  ]),
  client_version: Object.freeze([
    "fix A: point AnyWear-Agent's service-pin.json at the Service revision whose MINIMUM_CLIENT_VERSION is at least the declared value and reseal",
    'fix B: if the live floor itself is wrong, change AnyWear-Service/src/compatibility/client-versions.ts and deploy that Service release (a Service change, not an agent one)',
  ]),
});

/**
 * The two live pair rules.
 *
 * Rule 1: the agent's declared `api_commit` must equal the `api` gitlink the
 * deployed Service revision pins. Rule 2: the agent's declared `client_version`
 * must not be below the live `/health` floor. `service_commit` is never compared:
 * it is build-target provenance, and a Service merge that touches neither the
 * `api` gitlink nor the floor must not invalidate an agent artifact.
 */
export function assertAgentPair({ image, liveApiCommit, liveServiceCommit, liveFloor }) {
  const declaredApi = image.service_contract.api_commit;
  const declaredVersion = image.service_contract.client_version;
  const lines = [
    `deploy-agent pair rule 1: agent declares api_commit ${declaredApi}; deployed Service ${liveServiceCommit} pins ${liveApiCommit}`,
    `deploy-agent pair rule 2: agent declares client_version ${declaredVersion}; live /health minimum_client_version is ${liveFloor} (from deployed Service ${liveServiceCommit})`,
  ];
  const failures = [];
  if (declaredApi !== liveApiCommit) {
    failures.push(...lines.slice(0, 1), ...AGENT_PAIR_FIXES.api_commit.map((fix) => fix.replace('<live api gitlink>', liveApiCommit)));
  }
  if (declaredVersion < liveFloor) {
    failures.push(lines[1], ...AGENT_PAIR_FIXES.client_version);
  }
  for (const line of lines) process.stdout.write(`${line}\n`);
  if (failures.length) {
    throw new Error(`deploy-agent pair check refused before any change: ${failures.join(' | ')}`);
  }
  return { api_commit: declaredApi, client_version: declaredVersion };
}

/** Read the live Service `/health` floor under the deployed public endpoint. */
export async function readServiceFloor(apiBaseUrl, { fetchImpl = fetch, sleep, timeoutMs = SERVICE_HEALTH_TIMEOUT_MS } = {}) {
  if (typeof apiBaseUrl !== 'string' || !/^https:\/\//.test(apiBaseUrl)) throw new Error('Invalid deployed API endpoint');
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  const wait = sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = Date.now() + timeoutMs;
  let unavailability = 'no response';
  for (;;) {
    try {
      const response = await fetchImpl(`${apiBaseUrl}/health`, { signal: AbortSignal.timeout(15_000) });
      const body = await response.json();
      if (!response.ok || body?.status !== 'ok') {
        unavailability = `HTTP ${response.status} status ${body?.status ?? 'unavailable'}`;
      } else if (Number.isSafeInteger(body.minimum_client_version) && body.minimum_client_version >= 0) {
        return body.minimum_client_version;
      } else {
        throw new Error('The deployed Service /health minimum client version is not a non-negative safe integer');
      }
    } catch (error) {
      if (/minimum client version/.test(error.message)) throw error;
      unavailability = error.message;
    }
    if (Date.now() + 10_000 > deadline) break;
    await wait(10_000);
  }
  throw new Error(`The deployed Service /health did not report a floor: ${unavailability}`);
}

/**
 * Read the `api` gitlink a Service revision pins, over the read-only contents API.
 *
 * The token is minted in the `deploy` job because the live Service commit is only
 * known after the AWS session reads the Runtime stack; an App installation token
 * cannot cross a job boundary, so this is the second read-only `contents` read.
 */
export async function readApiGitlink(github, serviceCommit) {
  matches(serviceCommit, SHA, 'deployed Service commit');
  const entry = await github(`repos/${SERVICE_REPOSITORY}/contents/api?ref=${serviceCommit}`);
  if (entry?.type !== 'submodule' || typeof entry.sha !== 'string' || !SHA.test(entry.sha)) {
    throw new Error(`The Service revision ${serviceCommit} does not pin an api submodule gitlink`);
  }
  return entry.sha;
}

function deployedParameterMap(stack) {
  const map = new Map();
  for (const entry of stack?.Parameters ?? []) {
    if (typeof entry?.ParameterKey === 'string') map.set(entry.ParameterKey, entry.ParameterValue);
  }
  return map;
}

function requestedParameters({ imageDigest, agentCommit, targetGroupArn, databaseSecretArn }) {
  return Object.freeze({
    AgentImageDigest: imageDigest,
    AgentCommitSha: agentCommit,
    AgentTargetGroupArn: targetGroupArn,
    AgentDatabaseSecretArn: databaseSecretArn,
  });
}

async function deleteAgentChangeSet(io, changeSetName) {
  await io.awsAs('deploy', ['cloudformation', 'delete-change-set', '--stack-name', AGENT_STACK,
    '--change-set-name', changeSetName]);
}

async function waitForTerminalStack(io, stackName, { timeoutMs = 3_600_000, intervalMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const observed = await describeStack(io, stackName);
    const status = observed?.StackStatus ?? 'unavailable';
    if (terminalStackStatuses.has(status)) return observed;
    if (/ROLLBACK|FAILED/i.test(status)) throw new Error(`The agent stack update ended in ${status}`);
    if (Date.now() + intervalMs > deadline) throw new Error(`The agent stack did not become terminal; observed ${status}`);
    await io.sleep(intervalMs);
  }
}

/**
 * The agent change set's refusal rule (Issue #415).
 *
 * An ECS task definition's `ContainerDefinitions` is update-requiring-replacement
 * in CloudFormation, so **every** image bump replaces `AWS::ECS::TaskDefinition`
 * and rolls the service to the new revision. Refusing that replacement would
 * refuse every agent deployment after the first — the second publication and a
 * redeploy of the previous pair included — so the one allowed replacement is the
 * agent stack's own task definition under `Add`/`Modify`. Every `Remove`, and
 * every replacement of any other resource (the service, the alarms, the log
 * group, anything stateful), is still refused. The classification is printed row
 * by row for the operator, and a refusal deletes the change set before throwing.
 */
const AGENT_TASK_DEFINITION_LOGICAL_ID = 'AgentTaskDefinition';

function isAgentTaskDefinitionReplacement(change) {
  return (change.action_type === 'Modify' || change.action_type === 'Add')
    && change.resource_type === 'AWS::ECS::TaskDefinition'
    && typeof change.logical_id === 'string'
    && change.logical_id.startsWith(AGENT_TASK_DEFINITION_LOGICAL_ID);
}

export async function judgeAgentChangeSet(io, classification, changeSetName) {
  const changes = classification.resource_changes ?? [];
  for (const change of changes) {
    process.stdout.write(`${JSON.stringify({
      event: 'agent-change-set-row',
      action: change.action_type,
      logical_id: change.logical_id,
      resource_type: change.resource_type,
      replacement: change.replacement,
    })}\n`);
  }
  const offenders = changes.filter((change) => {
    if (change.action_type === 'Remove') return true;
    if (change.replacement !== 'True' && change.replacement !== 'Conditional') return false;
    // Only CloudFormation's definite `Replacement: True` on the agent task
    // definition is the normal image-bump shape; `Conditional` stays refused.
    return !(change.replacement === 'True' && isAgentTaskDefinitionReplacement(change));
  });
  if (offenders.length) {
    await deleteAgentChangeSet(io, changeSetName);
    const rows = changes.map((change) => (
      `${change.action_type}/${change.logical_id} replacement=${change.replacement}`));
    throw new Error(`deploy-agent refuses the agent change set ${changeSetName}: it contains ${offenders.length} resource(s) that would be replaced or removed (${rows.join(', ')}), so the change set was deleted and nothing was executed`);
  }
  return classification;
}

/** The one agent service's settle proof, on the shared ECS verdict. */
async function settleAgentService(io, { windowSeconds = DEPLOYMENT_SETTLE_SECONDS,
  pollSeconds = DEPLOYMENT_SETTLE_POLL_SECONDS } = {}) {
  const firstReadAt = io.now();
  const readSequence = [];
  for (let pollCount = 1; pollCount <= DEPLOYMENT_SETTLE_MAX_READS; pollCount++) {
    const readAt = io.now();
    const response = await io.aws(['ecs', 'describe-services', '--cluster', AGENT_CLUSTER, '--services', AGENT_SERVICE_NAME]);
    const service = (response.services ?? []).find((candidate) => candidate?.serviceName === AGENT_SERVICE_NAME);
    if (!service) throw new Error(`The agent ECS service ${AGENT_SERVICE_NAME} is not deployed`);
    const observation = ecsServiceObservation(service);
    const verdict = rolloutVerdict(observation, { nowMs: readAt, windowSeconds });
    readSequence.push({ read_at: observedAt(readAt), verdict: verdict.verdict,
      primary_deployment_id: verdict.deployment.primary_deployment_id,
      rollout_state: verdict.deployment.rollout_state,
      running_count: observation.running_count, desired_count: observation.desired_count });
    while (readSequence.length > 32) readSequence.shift();
    const countSettled = observation.running_count === observation.desired_count;
    if (verdict.deployment.settled && countSettled) {
      return {
        service: { service_name: observation.service_name, task_definition: observation.task_definition,
          primary_deployment_id: verdict.deployment.primary_deployment_id },
        settle: { window_seconds: windowSeconds, poll_seconds: pollSeconds, reads: pollCount,
          first_read_at: observedAt(firstReadAt), settled_at: observedAt(io.now()),
          waited_seconds: Math.max(0, Math.round((io.now() - firstReadAt) / 1000)) },
        baselineDeploymentIds: [verdict.deployment.primary_deployment_id],
      };
    }
    if (pollCount === DEPLOYMENT_SETTLE_MAX_READS) {
      const evidence = refusalEvidence({
        serviceName: AGENT_SERVICE_NAME, condition: 'rollout-stalled', verdict,
        readAtMs: readAt, windowSeconds, pollCount,
        deployments: observation.deployments, events: boundedServiceEvents(service), tasks: [], readSequence,
      });
      process.stdout.write(`${refusalLine(evidence)}\n`);
      throw new Error(rolloutRefusalMessage({ serviceName: AGENT_SERVICE_NAME, condition: 'rollout-stalled',
        deployments: evidence.deployments, readAtMs: readAt, ageSeconds: verdict.deployment.age_seconds }));
    }
    await io.sleep(pollSeconds * 1000);
  }
  throw new Error('The agent ECS settle proof ended without a verdict');
}

/**
 * `GET /chat/health`: the three identity fields and the #559 health contract.
 * `minimum_client_version` is the Service global floor (>= 27, equal to the
 * sealed service_contract.client_version), NOT the Agent chat floor 28 — that
 * floor is the sealed Agent source / `/chat/capabilities` contract replayed by
 * the verify job. The health must also carry chat_protocol and schema 9.
 */
export async function readChatHealth(apiBaseUrl, expected, { fetchImpl = fetch, sleep,
  timeoutMs = CHAT_HEALTH_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
  const wait = sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = Date.now() + timeoutMs;
  let unavailability = 'no response';
  for (;;) {
    try {
      const response = await fetchImpl(`${apiBaseUrl}/chat/health`, { signal: AbortSignal.timeout(15_000) });
      const body = await response.json();
      if (!response.ok || body?.status !== 'ok') {
        unavailability = `HTTP ${response.status} status ${body?.status ?? 'unavailable'}`;
      } else {
        const mismatches = [
          ['agent_commit', body.agent_commit, expected.agentCommit],
          ['agent_image_digest', body.agent_image_digest, expected.imageDigest],
          ['service_contract.api_commit', body.service_contract?.api_commit, expected.apiCommit],
        ].filter(([, observed, wanted]) => observed !== wanted);
        if (mismatches.length) {
          throw new Error(`The deployed /chat/health identity differs: ${mismatches
            .map(([field, observed, wanted]) => `${field} ${observed ?? 'absent'} != ${wanted}`).join('; ')}`);
        }
        if (!Number.isSafeInteger(body.minimum_client_version) || body.minimum_client_version < 0) {
          throw new Error('The deployed /chat/health minimum_client_version is not a non-negative safe integer');
        }
        if (!Number.isSafeInteger(body.service_contract?.client_version)) {
          throw new Error('The deployed /chat/health service_contract.client_version is not an integer');
        }
        // Issue #559 candidate tuple: the Service global floor >= 27 (health
        // minimum_client_version, not the Agent chat floor), chat_protocol
        // durable-checkpoint-v1 and A2 Agent schema 9. Old schema-8/v7 responses refuse.
        assertAgentChatHealth(body);
        return body;
      }
    } catch (error) {
      if (/differs: |not a non-negative safe integer|not an integer|checkpoint-memory candidate|checkpoint-memory tuple|durable-checkpoint-v1|agent chat health status|\/chat\/health minimum_client_version|Invalid agent chat health response|Invalid \/chat\/health service_contract|Invalid Agent schema version|Agent schema version [0-9]+ is refused/.test(error.message)) throw error;
      unavailability = error.message;
    }
    if (Date.now() + 10_000 > deadline) break;
    await wait(10_000);
  }
  throw new Error(`The deployed /chat/health did not answer: ${unavailability}`);
}

/**
 * The whole `deploy-agent` operation.
 *
 * `inputs` is the validated agent identity; `github` is the deploy job's read-only
 * `contents` reader; `bake` and `schemaGate` are injected in tests so every refusal
 * is credential-free testable.
 */
export async function deployAgent({ io, env, inputs,
  github, loadAsset = loadAgentImage, schemaGate = runAgentSchemaGate, bake = runAgentBakeGate,
  chatHealth = readChatHealth, serviceFloor = readServiceFloor, settle = settleAgentService }) {
  // Issue #436: the model values are stage configuration, resolved once from the
  // one reviewed declaration and this run's own account and region. The deploy
  // passes no model parameter, and a malformed configuration fails before any
  // credential-free read or mutation rather than after a deployment.
  const expectedModel = agentModelEnvironment(AGENT_MODEL_DECLARATION, {
    account: env.AWS_ACCOUNT_ID, region: env.AWS_REGION,
  });
  const base = await describeStack(io, AGENT_PLATFORM_STACK);
  if (!terminalStackStatuses.has(base?.StackStatus)) {
    throw new Error(`deploy-agent requires a terminal ${AGENT_PLATFORM_STACK}; observed ${base?.StackStatus ?? 'unavailable'}`);
  }
  const egress = await describeStack(io, AGENT_EGRESS_STACK);
  if (egress?.StackName !== AGENT_EGRESS_STACK || !terminalStackStatuses.has(egress.StackStatus)) {
    throw new Error(`deploy-agent requires a terminal ${AGENT_EGRESS_STACK}; deploy-egress is part of Beta's start sequence`);
  }
  const runtime = await describeStack(io, AGENT_RUNTIME_STACK);
  if (runtime?.StackName !== AGENT_RUNTIME_STACK) {
    throw new Error(`deploy-agent requires ${AGENT_RUNTIME_STACK}; deploy-egress, then deploy-runtime, then deploy-agent`);
  }
  if (!terminalStackStatuses.has(runtime.StackStatus)) {
    throw new Error(`deploy-agent requires a terminal ${AGENT_RUNTIME_STACK}; observed ${runtime.StackStatus}`);
  }
  const targetGroupArn = outputOf(runtime, 'AgentTargetGroupArn');
  if (typeof targetGroupArn !== 'string' || !/^arn:aws:elasticloadbalancing:/.test(targetGroupArn)) {
    throw new Error(`deploy-agent requires the ${AGENT_RUNTIME_STACK} AgentTargetGroupArn output; deploy-runtime installs it`);
  }
  const liveServiceCommit = deployedParameterMap(runtime).get('ServiceCommitSha');
  matches(liveServiceCommit, SHA, 'deployed Service commit');
  const databaseSecret = outputOf(base, 'AgentDatabaseSecretArn');
  if (typeof databaseSecret !== 'string' || !/^arn:aws:secretsmanager:/.test(databaseSecret)) {
    throw new Error(`deploy-agent requires the ${AGENT_PLATFORM_STACK} AgentDatabaseSecretArn output; deploy-platform installs it`);
  }

  // The bytes. The deploy job re-hashes the travelled files against the published
  // digests before any credential; this is the strict content read.
  const loaded = await loadAsset();
  const image = loaded.asset;
  if (image.tag !== inputs.agentArtifactTag) {
    throw new Error(`agent-image.json names tag ${image.tag}, not the dispatched ${inputs.agentArtifactTag}`);
  }
  if (image.service_source.service_commit !== inputs.serviceCommit) {
    throw new Error(`agent-image.json was sealed against Service ${image.service_source.service_commit}, not the dispatched ${inputs.serviceCommit}`);
  }

  // The live pair. Both rules run before `agent-bootstrap` and before any change
  // set, so a mismatch leaves no database, no secret value and no change set.
  const liveApiCommit = await readApiGitlink(github, liveServiceCommit);
  const apiBaseUrl = (
    await io.aws(['ssm', 'get-parameter', '--name', '/anywear/beta/api_base_url'])
  ).Parameter?.Value;
  if (typeof apiBaseUrl !== 'string' || !/^https:\/\//.test(apiBaseUrl)) {
    throw new Error('The stage contract api_base_url is unavailable');
  }
  // Issue #439: the identity the image verifies a bearer against is read here, before
  // `readServiceFloor`, the pair rules, `agent-bootstrap`, the schema probe, the
  // migration and the change set. A stage that cannot publish both identifiers
  // refuses the run while Beta is unchanged, instead of failing the stack update at
  // SSM resolution after the two one-shot mutations had already run. The same pair
  // is the read-back's expected value.
  const expectedCognito = await readAgentCognitoParameters(io);
  const liveFloor = await serviceFloor(apiBaseUrl, { sleep: io.sleep });
  // Issue #559 candidate tuple: Service global compiled floor 27 refuses a live
  // Service still on the old 26 floor before any mutation.
  assertServiceGlobalFloor(liveFloor);
  const pair = assertAgentPair({ image, liveApiCommit, liveServiceCommit, liveFloor });

  // The ECR tag→digest resolution and cross-check.
  const imageDigest = await resolveAgentImageDigest(io, inputs.agentArtifactTag, image.digest);
  process.stdout.write(`agent-artifacts ${inputs.agentArtifactTag} -> ${imageDigest} (declared ${image.digest})\n`);

  // The first mutation: the Platform-owned secret's value.
  const revision = { digest: imageDigest, commit: inputs.agentCommit };
  await io.oneShot('agent-bootstrap', revision);
  // The schema admission, then the migration. Both run under the agent verify and
  // agent migrate task roles; the gate refuses a non-prefix journal before the
  // migration is allowed to run.
  const boundary = await schemaGate({ io,
    release: { releaseTag: inputs.agentArtifactTag, agentCommit: inputs.agentCommit, imageDigest } });
  // Issue #559 A2 (Agent schema 8→9): an existing database with pending Agent
  // migrations is never migrated by ordinary deploy-agent. Old schema-8 writers
  // must be drained and the separately authorized cutover-agent-schema9
  // candidate gate (zero pending/running reply attempts + quiescence) must
  // approve the migration first; a fresh database has no applied rows and stays
  // admissible.
  const appliedJournalLength = boundary?.applied?.journal_length;
  const assetJournalLength = boundary?.asset?.journal_length;
  if (boundary?.asset?.current_version === 9 && Number.isSafeInteger(appliedJournalLength)
    && appliedJournalLength > 0 && Number.isSafeInteger(assetJournalLength)
    && appliedJournalLength < assetJournalLength) {
    throw new Error(`deploy-agent refuses the Agent schema ${String(boundary?.applied?.schema_version)}→9 migration automatically: old schema-8 writers must be drained and the separately authorized cutover-agent-schema9 candidate gate (zero pending/running reply attempts + quiescence) must approve the migration first; no change set was created`);
  }
  await io.oneShot('agent-migrate', revision);

  // The change set. The four parameters are the release identity, the
  // Runtime-owned target group and the Platform-owned secret ARN.
  const parameters = requestedParameters({ imageDigest, agentCommit: inputs.agentCommit,
    targetGroupArn, databaseSecretArn: databaseSecret });
  const changeSetName = agentChangeSetName(env);
  const agentStack = await deployStackRead(io, AGENT_STACK);
  if (agentStack !== undefined && !terminalStackStatuses.has(agentStack.StackStatus)) {
    throw new Error(`deploy-agent requires a terminal ${AGENT_STACK}; observed ${agentStack.StackStatus}`);
  }
  await io.deployAgentChangeSet({ parameters, changeSetName,
    args: agentCdkDeployArguments({ parameters, changeSetName, retentionProtection: env.INFRA_RETENTION_PROTECTION }) });
  const changeSet = await io.awsAs('deploy', ['cloudformation', 'describe-change-set', '--stack-name', AGENT_STACK,
    '--change-set-name', changeSetName]);
  const classification = await judgeAgentChangeSet(io, classifyChangeSet(changeSet), changeSetName);
  if (classification.converged) {
    if (changeSet !== undefined) await deleteAgentChangeSet(io, changeSetName);
  } else {
    await io.awsAs('deploy', ['cloudformation', 'execute-change-set', '--stack-name', AGENT_STACK,
      '--change-set-name', changeSetName]);
    io.markChanged(AGENT_STACK);
    await waitForTerminalStack(io, AGENT_STACK);
  }

  // The read-back: terminal stack, normalised template hash and the four parameters.
  const stack = await deployStackRead(io, AGENT_STACK);
  if (stack?.StackName !== AGENT_STACK || !terminalStackStatuses.has(stack.StackStatus)) {
    throw new Error(`The agent stack is not terminal after deploy; observed ${stack?.StackStatus ?? 'absent'}`);
  }
  const body = (await io.awsAs('deploy', ['cloudformation', 'get-template', '--stack-name', AGENT_STACK,
    '--template-stage', 'Original'])).TemplateBody;
  const template = typeof body === 'string' ? parseJson(body) : body;
  const after = deployedParameterMap(stack);
  for (const key of AGENT_DEPLOY_PARAMETER_KEYS) {
    if (after.get(key) !== parameters[key]) {
      throw new Error(`The deployed agent parameter ${key} does not match the requested deployment`);
    }
  }

  // The settle, the model-configuration read-back, the identity proof and the
  // 300-second three-signal bake.
  const settled = await settle(io);
  // Issue #436: after the settle, the registered task definition is read back under
  // the existing runtime session (`ecs:DescribeTaskDefinition`, an existing grant)
  // and the deployed template the operation already fetched proves the one
  // model-secret read. The secret itself is never read from this session.
  const registered = (await io.aws(['ecs', 'describe-task-definition',
    '--task-definition', settled.service.task_definition])).taskDefinition;
  assertAgentModelTaskDefinition(registered, expectedModel);
  const modelPolicy = assertAgentModelPolicy(template, expectedModel);
  // Issue #439: the same settled definition and the deployed template the operation
  // already fetched prove the two Cognito identifiers against the pair read before
  // the mutation, and prove they are parameter references rather than pasted values
  // or injected credentials.
  const cognito = assertAgentCognitoTaskDefinition(registered, expectedCognito);
  const cognitoParameters = assertAgentCognitoTemplate(template);
  process.stdout.write(`${JSON.stringify({ gate: 'beta-anywear-agent-cognito-configuration', result: 'proven',
    task_definition: settled.service.task_definition,
    environment: AGENT_COGNITO_ENVIRONMENT_NAMES,
    user_pool_id: cognito.COGNITO_USER_POOL_ID,
    client_id: cognito.COGNITO_CLIENT_ID,
    parameters: cognitoParameters,
    container_secrets: 0 })}\n`);
  process.stdout.write(`${JSON.stringify({ gate: 'beta-anywear-agent-model-configuration', result: 'proven',
    task_definition: settled.service.task_definition,
    environment: AGENT_MODEL_ENVIRONMENT_NAMES,
    provider: expectedModel.AGENT_MODEL_PROVIDER,
    model_id: expectedModel.AGENT_MODEL_ID,
    vision_model_id: expectedModel.AGENT_VISION_MODEL_ID,
    base_url: expectedModel.AGENT_MODEL_BASE_URL,
    secret_arn: expectedModel.AGENT_MODEL_API_KEY_SECRET_ARN,
    // The acceptance number first, then the observed packing: the run log alone
    // states what the proof counted and how CDK packed it, so `2` grants in `1`
    // statement reads as the app's minimizePolicies shape rather than a shortfall.
    task_role_secret_grants: modelPolicy.grants,
    task_role_secret_statements: modelPolicy.statements })}\n`);
  process.stdout.write(`${JSON.stringify({ gate: 'beta-anywear-agent-ecs-identity', result: 'proven',
    service: settled.service, settle: settled.settle })}\n`);
  const health = await chatHealth(apiBaseUrl, { agentCommit: inputs.agentCommit,
    imageDigest, apiCommit: pair.api_commit }, { sleep: io.sleep });
  process.stdout.write(`${JSON.stringify({ gate: 'beta-anywear-agent-chat-health', result: 'proven',
    agent_commit: health.agent_commit, agent_image_digest: health.agent_image_digest,
    service_contract: health.service_contract, minimum_client_version: health.minimum_client_version })}\n`);
  const gate = await bake({ stage: 'beta', apiBaseUrl, cluster: AGENT_CLUSTER,
    agentCommit: inputs.agentCommit, imageDigest, targetGroupArn, runtimeStack: AGENT_RUNTIME_STACK,
    baselineDeploymentIds: settled.baselineDeploymentIds,
    now: io.now, sleep: io.sleep, fetchImpl: fetch, runAws: await io.runtimeAwsRunner() });
  if (gate.result !== 'passed') {
    for (const line of agentBakeFailureLines(gate)) process.stdout.write(`${line}\n`);
    throw new Error(agentBakeFailureSummary(gate));
  }
  process.stdout.write(`${JSON.stringify({ gate: gate.name, result: gate.result,
    duration_seconds: gate.duration_seconds, probe_path: gate.probe.path,
    probes_sent: gate.probe.probes_sent,
    agent_commit: inputs.agentCommit, agent_image_digest: imageDigest,
    service_commit: inputs.serviceCommit, minimum_client_version: health.minimum_client_version,
    template_parameters: parameters })}\n`);
  return { agent_commit: inputs.agentCommit, agent_image_digest: imageDigest,
    service_commit: inputs.serviceCommit, target_group_arn: targetGroupArn,
    template_parameters: parameters, minimum_client_version: health.minimum_client_version };
}
