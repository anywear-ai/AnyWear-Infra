// Type declarations for the AnyWear-Infra stage and deployment contract.
//
// The module is plain ESM JavaScript; these declarations are the consumer-facing
// contract for the stage-contract parameter surface, the stack identities, the
// deployed-template normalisation, the task-definition identity, and the
// 300-second six-signal bake gate's stage-free constants and name builders. Issue
// #207 retired the operation/deployment record chain, so the record validators,
// the record-gate block validators and the schema-boundary record member are not
// declared here any more. No build step and no runtime dependencies.

/** The CloudFormation value kind a stage parameter needs. */
export type StageInputKind = 'String' | 'List';

/** One typed stage-base parameter definition. */
export interface StageParameter {
  /** Short parameter suffix, for example `vpc_id`. */
  readonly name: string;
  /** The `CfnParameter` value kind: `String` or `List`. */
  readonly kind: StageInputKind;
  /** Absolute published SSM name, for example `/anywear/beta/vpc_id`. */
  readonly parameter: string;
}

/** The stage the contract names apply to. */
export declare const STAGE_CONTRACT_STAGE: 'beta';

/** The 41 `/anywear/beta/...` names the Base publishes in every environment variant. */
export declare const STAGE_CONTRACT_PARAMETERS: readonly string[];

/**
 * The typed stage-parameter definitions, sorted by absolute SSM name. Every
 * definition is published; the identity phase that once made one conditional is
 * gone (#382).
 */
export declare function stageParameters(): readonly StageParameter[];

/** One recorded stage-contract input: parameter name, SSM version and value hash. */
export interface StageInputRow {
  readonly parameter: string;
  readonly version: string;
  readonly value_sha256: string;
}

/** Validate the sorted, unique stage-contract input rows a reader produced. */
export declare function validateStageInputs<T extends readonly StageInputRow[]>(rows: T): T;

/** The schema content hash derived from the recorded inputs. */
export declare function stageContractSchemaHash(rows: readonly StageInputRow[]): string;

/** The repository that owns the shared infrastructure, Foundation and stage base. */
export declare const INFRA_REPOSITORY: 'anywear-ai/AnyWear-Infra';

/** The repository that owns the release source; since #195 it produces no record. */
export declare const SERVICE_REPOSITORY: 'anywear-ai/AnyWear-Service';

/** Issue #415: the second sealed-artifact producer, named only by GitHub identity. */
export declare const AGENT_REPOSITORY: 'anywear-ai/AnyWear-Agent';

/** `platformStackName('beta')` -> `AnyWearPlatformStack-beta`. */
export declare function platformStackName(stage: string): string;

/** `runtimeStackName('beta')` -> `AnyWearRuntimeStack-beta`. */
export declare function runtimeStackName(stage: string): string;

/** `agentRuntimeStackName('beta')` -> `AnyWearAgentRuntimeStack-beta`. */
export declare function agentRuntimeStackName(stage: string): string;

/** The release slice's one stack and the Infra workflow that deploys it. */
export interface ServiceRuntimeStack {
  readonly name: string;
  readonly region: string;
  readonly workflow_path: string;
}

export declare const SERVICE_RUNTIME_STACK: ServiceRuntimeStack;

/** The declared normalisation of a deployed template, as human-readable rules. */
export declare const DEPLOYED_TEMPLATE_NORMALISATION: readonly string[];

/**
 * Return a normalised copy of a deployed or synthesized CloudFormation template:
 * resource `Metadata` removed, the `CDKMetadata` resource and the
 * `CDKMetadataAvailable` condition dropped. The input is not mutated.
 */
export declare function normaliseDeployedTemplate(template: unknown): Record<string, unknown>;

/** The canonical sha256 of a deployed template after {@link normaliseDeployedTemplate}. */
export declare function canonicalDeployedTemplateHash(template: unknown): string;

/** The fixed, ordered names of the six baked signals. */
export declare const DEPLOYMENT_GATE_SIGNAL_NAMES: readonly string[];

/** The three GetQueueAttributes names the live SQS API accepts for depth. */
export declare const DEPLOYMENT_SQS_DEPTH_ATTRIBUTES: readonly string[];

/** The one stage-free threshold table, keyed by signal name. */
export declare const DEPLOYMENT_GATE_THRESHOLDS: Readonly<Record<string, Readonly<Record<string, number>>>>;

/** The fixed comparison string of each signal, keyed by signal name. */
export declare const DEPLOYMENT_GATE_COMPARISONS: Readonly<Record<string, string>>;

/**
 * One worker alarm's stage-free calibration. Every field feeds the deployed
 * `AWS::CloudWatch::Alarm` or the metric filter that publishes its metric, so the
 * alarm and the contract cannot drift.
 */
export interface WorkerAlarmThreshold {
  /** The metric the worker's log filter publishes. */
  readonly metric: string;
  /** The CloudWatch statistic the alarm evaluates. */
  readonly statistic: 'Maximum' | 'Sum';
  /** The alarm period in seconds. */
  readonly period_seconds: number;
  /** Consecutive periods the alarm evaluates. */
  readonly evaluation_periods: number;
  /** The stage-free threshold. */
  readonly threshold: number;
  /** The comparison operator, in the low-level CloudFormation vocabulary. */
  readonly comparison: 'greater_than_threshold' | 'less_than_threshold';
  /** What a missing datapoint means: `breaching` is the fail-closed setting. */
  readonly treat_missing_data: 'breaching' | 'notBreaching';
}

/**
 * Issue #321: the two worker standing-state alarm thresholds, keyed by the worker
 * signal name. They are not deployment-gate signals: `DEPLOYMENT_GATE_SIGNAL_NAMES`
 * and the 300-second bake never read them.
 */
export declare const WORKER_ALARM_THRESHOLDS: Readonly<Record<
  'object_deletion_abandoned' | 'object_deletion_reaper_tick', WorkerAlarmThreshold>>;

/** The gate window: exactly 300 seconds. */
export declare const DEPLOYMENT_GATE_DURATION_SECONDS: 300;

/** Probe cadence: one `GET /readyz` every 15 seconds. */
export declare const DEPLOYMENT_GATE_PROBE_INTERVAL_SECONDS: 15;

/** Minimum probes and the ALB `RequestCount` floor for a usable 5xx denominator. */
export declare const DEPLOYMENT_GATE_REQUEST_FLOOR: 15;

/** The probe budget of a 300-second window. */
export declare const DEPLOYMENT_GATE_MAX_PROBES: 20;

/** The suffix every bake-gate name carries: `-anywear-deployment-bake`. */
export declare const DEPLOYMENT_GATE_NAME_SUFFIX: 'anywear-deployment-bake';

/** `deploymentBakeName('beta')` -> `beta-anywear-deployment-bake`. */
export declare function deploymentBakeName(stage: string): string;

/** The stage encoded in `AnyWearRuntimeStack-<stage>`. */
export declare function runtimeStageFromStack(stackName: string): string;

/** The deployed alarm names for one signal, for example `beta-anywear-alb-5xx`. */
export declare function deploymentAlarmName(stage: string, signalName: string): readonly string[];

/** The six signals' deployed alarm names, keyed by signal name. */
export declare function deploymentAlarmNames(stage: string): Readonly<Record<string, readonly string[]>>;

/** The stage-base queues the bake reads, keyed by purpose. */
export declare function deploymentQueueNames(stage: string): {
  readonly vto: string;
  readonly vto_dlq: string;
  readonly auto_tagging: string;
  readonly auto_tagging_dlq: string;
};

/** The normalized task-definition identity whose content hash names a deployment. */
export interface StableTaskDefinition {
  readonly family: unknown;
  readonly taskRoleArn: unknown;
  readonly executionRoleArn: unknown;
  readonly networkMode: unknown;
  readonly cpu: unknown;
  readonly memory: unknown;
  readonly container: {
    readonly name: unknown;
    readonly image: string;
    readonly command: unknown;
    readonly environment: readonly { readonly name: string; readonly value: string }[];
  };
}

/** Normalize a deployed task definition to its stable identity fields. */
export declare function stableTaskDefinition(definition: unknown): StableTaskDefinition;

/** The sha256 content hash of the normalized task definition. */
export declare function taskDefinitionContentHash(definition: unknown): string;

// Issue #415: the second sealed-artifact identity's three-signal bake. The names
// and thresholds are stage-free; only the three deployed alarm names carry the
// stage. The six-signal `DEPLOYMENT_GATE_*` surface above is unchanged.

/** The suffix every agent bake-gate name carries: `-anywear-agent-bake`. */
export declare const AGENT_BAKE_NAME_SUFFIX: 'anywear-agent-bake';

/** The fixed, ordered names of the three agent baked signals. */
export declare const AGENT_BAKE_SIGNAL_NAMES: readonly string[];

/** The one stage-free agent threshold table, keyed by signal name. */
export declare const AGENT_BAKE_THRESHOLDS: Readonly<Record<string, Readonly<Record<string, number>>>>;

/** The fixed comparison string of each agent signal, keyed by signal name. */
export declare const AGENT_BAKE_COMPARISONS: Readonly<Record<string, string>>;

/** `agentBakeName('beta')` -> `beta-anywear-agent-bake`. */
export declare function agentBakeName(stage: string): string;

/** The stage encoded in `AnyWearAgentRuntimeStack-<stage>`. */
export declare function agentStageFromStack(stackName: string): string;

/** The three deployed agent alarm names for one signal, for example `beta-anywear-agent-5xx`. */
export declare function agentAlarmName(stage: string, signalName: string): readonly string[];

/** The three agent signals' deployed alarm names, keyed by signal name. */
export declare function agentAlarmNames(stage: string): Readonly<Record<string, readonly string[]>>;

// Issue #436: the model values the agent image reads from its task environment.
// They are reviewed stage configuration, not release identity, and the API key is
// referenced by name — never by value. Issue #500 adds the vision model id.

/** The five exact task-environment names the agent image reads. */
export declare const AGENT_MODEL_ENVIRONMENT_NAMES: readonly [
  'AGENT_MODEL_PROVIDER',
  'AGENT_MODEL_ID',
  'AGENT_MODEL_BASE_URL',
  'AGENT_MODEL_API_KEY_SECRET_ARN',
  'AGENT_VISION_MODEL_ID',
];

/** One reviewed agent model declaration. */
export interface AgentModelDeclaration {
  /** The provider label the image selects a client for, for example `deepseek`. */
  readonly provider: string;
  /**
   * The provider's model id for text-only, default and `wardrobe_scout` runs,
   * for example `deepseek-flash`.
   */
  readonly modelId: string;
  /** The provider's model id for image-bearing runs, for example `deepseek-flash`. */
  readonly visionModelId: string;
  /** The provider's API base URL; `https://` only. */
  readonly baseUrl: string;
  /** The reviewed API-key secret name the operator must create byte for byte. */
  readonly apiKeySecretName: string;
}

/** The reviewed agent model declaration (provider, text and vision model ids, base URL, secret name). */
export declare const AGENT_MODEL_DECLARATION: AgentModelDeclaration;

/** The stack or run coordinates the partial API-key secret ARN is derived from. */
export interface AgentModelCoordinates {
  /** The twelve-digit AWS account, for example `650880818323`. */
  readonly account?: string;
  /** The AWS region, for example `ap-east-1`. */
  readonly region?: string;
}

/**
 * Resolve one agent model declaration to the five task environment entries, or
 * throw. The fourth entry is the partial API-key secret ARN built from `account`
 * and `region`; a malformed declaration, name, account or region throws.
 */
export declare function agentModelEnvironment(
  declaration?: AgentModelDeclaration,
  coordinates?: AgentModelCoordinates,
): Readonly<Record<(typeof AGENT_MODEL_ENVIRONMENT_NAMES)[number], string>>;

// Issue #195 retired the Foundation per-service deploy roles. The Runtime stack is
// deployed by the existing `beta-infra-deploy-role` through the standard CDK
// bootstrap path, so the role-naming and OIDC-subject helpers left with them.
