import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elasticloadbalancingv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import {
  AGENT_BAKE_THRESHOLDS, AGENT_MODEL_DECLARATION, agentAlarmNames, agentModelEnvironment, agentRuntimeStackName,
} from './contracts.mjs';
import { standardSynthesizer } from './runtime-stack';

export interface AgentRuntimeStackProps extends cdk.StackProps {
  stage: 'beta' | 'prod';
}

/** The two Availability Zones of the Platform VPC the agent subnets come from. */
const ZONES = ['ap-east-1a', 'ap-east-1b'];

/**
 * The agent's compute and ingress target (Issue #415).
 *
 * This is the second sealed-artifact identity's disposable stack. It holds exactly
 * one ECS service, its one task definition, its own task and execution roles, the
 * `/anywear/beta/agent` log group and the three alarms the 300-second agent bake
 * reads. Everything persistent — the `anywear-agent` ECR repository, the
 * `/anywear/beta/agent_database` secret container, the agent security group and the
 * three one-shot task roles — belongs to `AnyWearPlatformStack-beta`, and the load
 * balancer and the agent target group belong to `AnyWearRuntimeStack-beta`, so this
 * stack can be deleted and recreated without losing an artifact, a credential or a
 * target.
 *
 * The four required parameters are the whole release identity: the image digest,
 * the agent commit, the Runtime-owned target group ARN the service registers into,
 * and the Platform-owned DSN secret ARN. Every other stack input is a
 * `/anywear/beta/*` SSM parameter. The one exception is the agent's five model
 * environment values (issue #436; issue #500 adds the vision model id): they are
 * reviewed stage configuration from `AGENT_MODEL_DECLARATION` — the provider, the
 * text model id, the vision model id, the base URL and the partial ARN of the
 * `/anywear/beta/agent_model_api_key` secret — spread into the container's
 * environment, with one read grant on the task role. None of them is a parameter,
 * so the deploy's parameter surface stays exactly the four. Since #439
 * the environment also carries the two Cognito identifiers the image verifies a
 * bearer against, read from `/anywear/beta/cognito_user_pool_id` and
 * `/anywear/beta/cognito_client_id` like every other stage-base input. Since #440
 * it also carries the Service base the image's tools call, read from
 * `/anywear/beta/api_base_url` — the API CloudFront base — as the third stage-base
 * input beside #436's model values and #439's Cognito pair.
 */
export class AgentRuntimeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AgentRuntimeStackProps) {
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? standardSynthesizer() });
    if (props.stage !== 'beta') {
      throw new Error(`The Agent Runtime stack synthesizes only for the beta stage (got ${props.stage})`);
    }
    const stage = props.stage;
    const read = (name: string) => ssm.StringParameter.valueForStringParameter(this, `/anywear/${stage}/${name}`);

    // The four required parameters carry no default, so a deploy that omits one
    // fails CloudFormation validation instead of inheriting a previous release.
    const agentImageDigest = new cdk.CfnParameter(this, 'AgentImageDigest', {
      type: 'String',
      description: 'Immutable ECR image digest of the sealed agent artifact',
      allowedPattern: '^sha256:[a-f0-9]{64}$',
      constraintDescription: 'Must be a sha256 OCI image digest',
    });
    const agentCommitSha = new cdk.CfnParameter(this, 'AgentCommitSha', {
      type: 'String',
      description: 'Exact AnyWear-Agent commit represented by the image',
      allowedPattern: '^[a-f0-9]{40}$',
    });
    const agentTargetGroupArn = new cdk.CfnParameter(this, 'AgentTargetGroupArn', {
      type: 'String',
      description: 'The AgentTargetGroupArn output of AnyWearRuntimeStack-beta',
      allowedPattern: '^arn:aws:elasticloadbalancing:[a-z0-9-]+:[0-9]{12}:targetgroup/.+$',
    });
    const agentDatabaseSecretArn = new cdk.CfnParameter(this, 'AgentDatabaseSecretArn', {
      type: 'String',
      description: 'The Platform-owned /anywear/beta/agent_database secret ARN',
      allowedPattern: '^arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:.+$',
    });

    const subnetParameter = ssm.StringListParameter.valueForTypedListParameter(
      this, `/anywear/${stage}/private_subnet_ids`,
    );
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'AgentVpc', {
      vpcId: read('vpc_id'),
      availabilityZones: ZONES,
      privateSubnetIds: [cdk.Fn.select(0, subnetParameter), cdk.Fn.select(1, subnetParameter)],
    });
    const cluster = ecs.Cluster.fromClusterAttributes(this, 'AgentCluster', {
      clusterName: read('ecs_cluster_name'),
      vpc,
      securityGroups: [],
    });
    const agentRepository = ecr.Repository.fromRepositoryAttributes(this, 'AgentRepository', {
      repositoryArn: read('agent_repository_arn'),
      repositoryName: read('agent_repository_name'),
    });
    const agentRepositoryUri = read('agent_repository_uri');
    const agentSecurityGroup = ec2.SecurityGroup.fromSecurityGroupId(this, 'AgentSecurityGroup',
      read('agent_security_group_id'), { allowAllOutbound: true, mutable: false });
    // The target group is Runtime-owned; importing it by ARN keeps the two stacks
    // independently deletable, which a cross-stack export would prevent. Its load
    // balancer ARN is the auxiliary `/anywear/beta/api_load_balancer_arn` parameter
    // the Runtime stack publishes, so the two ALB alarms below can carry the
    // `LoadBalancer` dimension without a fifth required stack parameter.
    const agentTargetGroup = elasticloadbalancingv2.ApplicationTargetGroup.fromTargetGroupAttributes(
      this, 'AgentTargetGroup',
      {
        targetGroupArn: agentTargetGroupArn.valueAsString,
        loadBalancerArns: ssm.StringParameter.valueForStringParameter(
          this, `/anywear/${stage}/api_load_balancer_arn`),
      },
    );

    // The service's own two roles. The execution role pulls only `anywear-agent`;
    // the task role reads only the agent's two secrets — the DSN container and,
    // since #436, the model API key. Neither is granted the Aurora master
    // credential, and neither can pull the Service image.
    const agentTaskRole = new iam.Role(this, 'AgentTaskRole', {
      roleName: `${stage}-anywear-agent-task`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    const agentServiceExecutionRole = new iam.Role(this, 'AgentServiceExecutionRole', {
      roleName: `${stage}-anywear-agent-service-execution`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    agentServiceExecutionRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
    );
    agentRepository.grantPull(agentServiceExecutionRole);
    secretsmanager.Secret.fromSecretCompleteArn(this, 'AgentDatabaseSecret',
      agentDatabaseSecretArn.valueAsString).grantRead(agentTaskRole);
    // Issue #436: the model credential is a name reference, never a value. The
    // name-only import leaves `encryptionKey` undefined, so this grant is the two
    // secretsmanager reads on exactly this one secret's `-??????` versions and
    // carries no KMS statement; the task role reads the key at startup.
    secretsmanager.Secret.fromSecretNameV2(this, 'AgentModelApiKeySecret',
      AGENT_MODEL_DECLARATION.apiKeySecretName).grantRead(agentTaskRole);

    // Issue #436: the model environment values the image's `readRuntimeConfig`
    // reads are stage configuration, not release identity, so they are resolved
    // here from the reviewed declaration instead of a fifth parameter or an SSM
    // read. Issue #500 adds AGENT_VISION_MODEL_ID to that set.
    const agentModel = agentModelEnvironment(AGENT_MODEL_DECLARATION, {
      account: cdk.Stack.of(this).account,
      region: cdk.Stack.of(this).region,
    });

    // Issue #439: the identity the image's `createVerifier` reads is the stage's
    // published Cognito pair — the same two `/anywear/beta/*` parameters the API
    // task already carries — so one access token is valid for the Service and the
    // agent. Both are identifiers, not credentials: they are resolved at synthesis
    // and enter only the container's `environment`, never `secrets`.
    const agentCognito = Object.freeze({
      COGNITO_USER_POOL_ID: read('cognito_user_pool_id'),
      COGNITO_CLIENT_ID: read('cognito_client_id'),
    });

    const logGroup = new logs.LogGroup(this, 'AgentLogGroup', {
      logGroupName: `/anywear/${stage}/agent`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'AgentTaskDefinition', {
      family: `${stage}-anywear-agent`,
      cpu: 512,
      memoryLimitMiB: 1024,
      taskRole: agentTaskRole,
      executionRole: agentServiceExecutionRole,
    });
    taskDefinition.addContainer('AgentContainer', {
      image: ecs.ContainerImage.fromRegistry(`${agentRepositoryUri}@${agentImageDigest.valueAsString}`),
      command: ['node', 'dist/agent.js'],
      // The container resolves its own connection from the secret ARN; no host,
      // port, user, password or assembled DSN appears in the template, so
      // "the task definition carries no DSN" is a byte-level fact.
      environment: {
        STAGE: stage,
        NODE_ENV: 'production',
        AWS_REGION: cdk.Stack.of(this).region,
        AGENT_COMMIT_SHA: agentCommitSha.valueAsString,
        IMAGE_DIGEST: agentImageDigest.valueAsString,
        AGENT_DB_SECRET_ARN: agentDatabaseSecretArn.valueAsString,
        PORT: '3000',
        ...agentModel,
        ...agentCognito,
        // Issue #440: the Service the tools call. The stage publishes its base at
        // `/anywear/beta/api_base_url`; the value resolves to the API CloudFront
        // base, the only Service endpoint a private-subnet task reaches without an
        // ingress rule or the distribution's origin-verify header.
        SERVICE_API_BASE_URL: read('api_base_url'),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'agent' }),
      portMappings: [{ containerPort: 3000, name: 'http', appProtocol: ecs.AppProtocol.http }],
      healthCheck: {
        command: ['CMD-SHELL', 'node -e "fetch(\'http://127.0.0.1:3000/readyz\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"'],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(30),
      },
    });

    const service = new ecs.FargateService(this, 'AgentService', {
      serviceName: `${stage}-anywear-agent`,
      cluster,
      taskDefinition,
      desiredCount: 1,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      assignPublicIp: false,
      securityGroups: [agentSecurityGroup],
      // The Private tier is the only subnet group the agent service runs in; the
      // Egress stack supplies its NAT route while Beta runs, so the image pull and
      // the database connection use that one path.
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      healthCheckGracePeriod: cdk.Duration.seconds(60),
      enableExecuteCommand: false,
    });
    service.attachToApplicationTargetGroup(agentTargetGroup);

    // The three alarms the 300-second agent bake reads; the names and thresholds
    // come from the pinned contract, so the bake and the deployed alarms cannot
    // name different resources or judge different numbers.
    const alarmNames = agentAlarmNames(stage);
    const alarmProps = {
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    } as const;
    new cloudwatch.Alarm(this, 'Agent5xxAlarm', {
      ...alarmProps,
      alarmName: alarmNames.agent_target_5xx_rate[0],
      metric: agentTargetGroup.metrics.httpCodeTarget(
        elasticloadbalancingv2.HttpCodeTarget.TARGET_5XX_COUNT,
        { statistic: cloudwatch.Stats.SUM, period: cdk.Duration.minutes(1) },
      ),
      threshold: AGENT_BAKE_THRESHOLDS.agent_target_5xx_rate.max_5xx,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
    });
    new cloudwatch.Alarm(this, 'AgentP95LatencyAlarm', {
      ...alarmProps,
      alarmName: alarmNames.agent_target_p95_latency[0],
      // TargetResponseTime is published in seconds, so 5 is the gate's 5000 ms.
      metric: agentTargetGroup.metrics.targetResponseTime({
        statistic: cloudwatch.Stats.p(95),
        period: cdk.Duration.minutes(1),
      }),
      threshold: AGENT_BAKE_THRESHOLDS.agent_target_p95_latency.max_milliseconds / 1000,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
    });
    const containerInsights = (metricName: string) => new cloudwatch.Metric({
      namespace: 'AWS/ECS/ContainerInsights',
      metricName,
      dimensionsMap: { ClusterName: cluster.clusterName, ServiceName: service.serviceName },
      statistic: cloudwatch.Stats.AVERAGE,
      period: cdk.Duration.minutes(1),
    });
    new cloudwatch.Alarm(this, 'AgentRunningNotDesiredAlarm', {
      ...alarmProps,
      alarmName: alarmNames.agent_ecs_running_not_desired[0],
      // The one agent service's count half. The bake's tolerance is a *positive
      // desired-minus-running gap sustained for 120 seconds*
      // (`longest_gap_seconds >= 120`), so the deployed alarm encodes the same
      // thing: the difference is zero or negative when the service is at its
      // desired count, and a positive value is the gap. Two consecutive 60-second
      // periods above 0 are exactly the contract's 120 seconds before it fires.
      // A threshold of the contract's 120 next to a 0/1 gap would never fire.
      //
      // The expression is deliberately a bare difference: CloudWatch metric math
      // rejects the aggregate form `MAX([desired - running, 0])` that the first
      // deployment used, because MAX received one time series and one scalar
      // (`Unsupported operand type(s) for MAX: '[Array[TimeSeries, Scalar]]'`).
      // No aggregate is needed — `GreaterThanThreshold 0` already ignores a
      // negative value (running above desired during a rollout).
      metric: new cloudwatch.MathExpression({
        expression: 'desired - running',
        usingMetrics: {
          desired: containerInsights('DesiredTaskCount'),
          running: containerInsights('RunningTaskCount'),
        },
        period: cdk.Duration.minutes(1),
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 2,
    });

    new cdk.CfnOutput(this, 'AgentServiceName', { value: service.serviceName });
    new cdk.CfnOutput(this, 'AgentStackName', { value: agentRuntimeStackName(stage) });
  }
}
