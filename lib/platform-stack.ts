import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { AsyncRuntime } from './async-runtime';
import type { ArtifactInputs } from './artifact-inputs';
import { grantBetaDedicatedRoles } from './beta-role-grants';
import { StageContract } from './stage-contract';
import { BASE_EXPORTS } from './base-exports';
import apiDistributionIdentity from './api-distribution.json';

export const DEFAULT_QWEATHER_API_HOST = 'jt4d94d58q.re.qweatherapi.com';

// Issue #166: the API CloudFront distribution moved from the Service-owned
// Runtime stack into the persistent Base stack. Its logical ID is pinned to the
// live source logical ID and its CloudFormation stack-refactor MOVE adopts the
// same physical distribution (and therefore keeps its `*.cloudfront.net` domain).
// Since #254 its origin is the `ApiOriginDomainName` stack parameter instead of a
// synthesis literal, so a Runtime deploy can repoint the edge without a Base
// content change. `test/infra.test.ts` asserts the synthesized resource carries
// it.
export const API_DISTRIBUTION_IDENTITY = Object.freeze(apiDistributionIdentity);

export interface PlatformStackProps extends cdk.StackProps {
  stage: string;
  artifactInputs: ArtifactInputs;
  ecrImageRetention?: boolean;
  qWeatherApiHost?: string;
}

export class PlatformStack extends cdk.Stack {
  readonly stageName: string;
  readonly repository: ecr.Repository;
  readonly vtoQueue: sqs.Queue;
  readonly vtoDeadLetterQueue: sqs.Queue;
  readonly autoTaggingQueue: sqs.Queue;
  readonly autoTaggingDeadLetterQueue: sqs.Queue;
  readonly imageDerivativesQueue: sqs.Queue;
  readonly imageDerivativesDeadLetterQueue: sqs.Queue;
  readonly wardrobeBucket: s3.Bucket;
  readonly clientBucket?: s3.Bucket;
  readonly clientDistribution?: cloudfront.Distribution;
  apiDistribution?: cloudfront.CfnDistribution;
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;
  readonly qWeatherApiKeySecret: secretsmanager.ISecret;
  readonly vpc?: ec2.Vpc;
  readonly database?: rds.DatabaseCluster;
  readonly cluster?: ecs.Cluster;
  readonly apiSecurityGroup?: ec2.SecurityGroup;
  readonly workerSecurityGroup?: ec2.SecurityGroup;
  readonly oneShotSecurityGroup?: ec2.SecurityGroup;
  readonly loadBalancerSecurityGroup?: ec2.SecurityGroup;
  readonly migrationTaskRole?: iam.Role;
  readonly verificationTaskRole?: iam.Role;
  readonly oneShotExecutionRole?: iam.Role;
  readonly oneShotLogGroup?: logs.LogGroup;
  readonly operationsTopic?: sns.Topic;
  readonly lifecycleTaskRole?: iam.Role;
  readonly cleanupTaskRole?: iam.Role;
  // Issue #415: the second sealed-artifact identity's persistent Platform state.
  // `agent-bootstrap` runs before the agent stack exists and all three must
  // outlive `stop-runtime`, so they belong here, not in a disposable stack.
  readonly agentRepository?: ecr.Repository;
  readonly agentDatabaseSecret?: secretsmanager.Secret;
  readonly agentSecurityGroup?: ec2.SecurityGroup;
  readonly agentBootstrapTaskRole?: iam.Role;
  readonly agentVerifyTaskRole?: iam.Role;
  readonly agentMigrateTaskRole?: iam.Role;
  readonly agentExecutionRole?: iam.Role;

  constructor(scope: Construct, id: string, props: PlatformStackProps) {
    super(scope, id, props);

    const { stage } = props;
    this.stageName = stage;
    const isDev = stage === 'dev';
    const isNonProd = stage === 'dev' || stage === 'beta';
    const isProd = stage === 'prod';
    const isBeta = stage === 'beta';
    const asyncRuntime = new AsyncRuntime(this, 'AsyncRuntime', {
      stage, production: isProd, retainState: isBeta, runtimePolicy: props.artifactInputs.runtimePolicy,
      ecrImageRetention: props.ecrImageRetention,
    });
    this.repository = asyncRuntime.repository;
    this.vtoQueue = asyncRuntime.vtoQueue;
    this.vtoDeadLetterQueue = asyncRuntime.vtoDeadLetterQueue;
    this.autoTaggingQueue = asyncRuntime.autoTaggingQueue;
    this.autoTaggingDeadLetterQueue = asyncRuntime.autoTaggingDeadLetterQueue;
    this.imageDerivativesQueue = asyncRuntime.imageDerivativesQueue;
    this.imageDerivativesDeadLetterQueue = asyncRuntime.imageDerivativesDeadLetterQueue;

    if (stage === 'beta') {
      this.operationsTopic = new sns.Topic(this, 'OperationsTopic', {
        topicName: 'beta-anywear-operations',
        displayName: 'AnyWear Beta operations',
      });
      for (const email of ['windy005@126.com', 'luma26c@gmail.com'] as const) {
        this.operationsTopic.addSubscription(new snsSubscriptions.EmailSubscription(email));
      }
    }

    // Issue #166: the Beta Base stack owns no egress. Its Private tier is
    // isolated like the Isolated tier; `AnyWearEgressStack-beta` attaches the
    // NAT and route tables while the environment is running, so deleting that
    // stack removes egress without touching any Base resource. Production keeps
    // its existing resident topology (it has no Egress stack in this change).
    this.vpc = isDev ? undefined : new ec2.Vpc(this, 'AnyWearVpc', {
      maxAzs: 2,
      ...(isBeta ? {
        natGateways: 0,
        subnetConfiguration: [
          { name: 'Public', subnetType: ec2.SubnetType.PUBLIC },
          { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
          { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        ],
      } : { natGateways: 1 }),
    });

    const preSignUpLambda = isNonProd
      ? new lambdaNodejs.NodejsFunction(this, 'PreSignUpLambda', {
          functionName: `${stage}-anywear-pre-sign-up`,
          runtime: lambda.Runtime.NODEJS_24_X,
          code: lambda.Code.fromAsset(props.artifactInputs.lambdas['pre-sign-up'].path),
          handler: 'index.handler',
          environment: { STAGE: stage },
          // The registration decision made one network read inside this invocation,
          // so the trigger gets a deadline above its own bounded read instead of the
          // platform's 3-second default (issue #213, NFR).
          timeout: cdk.Duration.seconds(10),
        })
      : undefined;
    if (preSignUpLambda && stage === 'beta') {
      this.setLambdaLogRetention(preSignUpLambda, logs.RetentionDays.TWO_WEEKS);
    }

    const syncLambda = new lambdaNodejs.NodejsFunction(this, 'PostConfirmationSyncLambda', {
      functionName: `${stage}-anywear-post-confirmation-sync`,
      runtime: lambda.Runtime.NODEJS_24_X,
      code: lambda.Code.fromAsset(props.artifactInputs.lambdas['post-confirmation'].path),
      handler: 'index.handler',
      vpc: this.vpc,
      vpcSubnets: this.vpc
        ? { subnetType: isBeta ? ec2.SubnetType.PRIVATE_ISOLATED : ec2.SubnetType.PRIVATE_WITH_EGRESS }
        : undefined,
      environment: { STAGE: stage },
      timeout: cdk.Duration.seconds(30),
    });
    if (stage === 'beta') {
      this.setLambdaLogRetention(syncLambda, logs.RetentionDays.TWO_WEEKS);
    }
    const betaAdmissionParameters: ssm.StringParameter[] = [];
    if (stage === 'beta') {
      // The tester allowlist is the only admission input, and it is the only
      // `/anywear/beta/*` admission parameter. CloudFormation creates the empty
      // default; lifecycle operations own the runtime value, so a deploy never
      // includes the current list.
      betaAdmissionParameters.push(new ssm.StringParameter(this, 'TesterAllowlist', {
        parameterName: '/anywear/beta/tester_allowlist',
        stringValue: '[]',
      }));
      // Registration is the one admission decision, so only the PreSignUp trigger
      // reads the list. PostConfirmation provisions without reading admission.
      preSignUpLambda!.addToRolePolicy(new iam.PolicyStatement({
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        resources: betaAdmissionParameters.map((parameter) => parameter.parameterArn),
      }));
    }

    this.userPool = new cognito.UserPool(this, 'AnyWearUserPool', {
      userPoolName: `${stage}-anywear-user-pool`,
      // Issue #166: persistent identity survives the deletion of the Egress and
      // Runtime stacks. Retain sets both DeletionPolicy and UpdateReplacePolicy.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      customAttributes: {
        e2e_bootstrap: new cognito.StringAttribute({ mutable: false }),
      },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      lambdaTriggers: {
        ...(preSignUpLambda ? { preSignUp: preSignUpLambda } : {}),
        postConfirmation: syncLambda,
      },
    });
    this.userPoolClient = new cognito.UserPoolClient(this, 'AnyWearUserPoolClient', {
      userPool: this.userPool,
      generateSecret: false,
      // `custom:e2e_bootstrap` stays in the pool schema (AWS cannot delete a custom
      // attribute) but is inert: the app client no longer reads it.
      readAttributes: new cognito.ClientAttributes()
        .withStandardAttributes({ email: true, emailVerified: true }),
      writeAttributes: new cognito.ClientAttributes().withStandardAttributes({ email: true }),
      authFlows: { userSrp: true, ...(stage === 'beta' ? { adminUserPassword: true } : {}) },
    });

    new ssm.StringParameter(this, 'UserPoolIdParam', {
      parameterName: `/anywear/${stage}/cognito_user_pool_id`,
      stringValue: this.userPool.userPoolId,
    });
    new ssm.StringParameter(this, 'UserPoolClientIdParam', {
      parameterName: `/anywear/${stage}/cognito_client_id`,
      stringValue: this.userPoolClient.userPoolClientId,
    });

    // Issue #166: Beta's persistent data outlives every disposable stack. Retain
    // applies `DeletionPolicy` and `UpdateReplacePolicy: Retain` to the bucket,
    // so `autoDeleteObjects` (which is incompatible with retaining) is off.
    const retainPersistent = isProd || isBeta;
    this.wardrobeBucket = new s3.Bucket(this, 'AnyWearWardrobeBucket', {
      bucketName: `${stage}-anywear-wardrobe-bucket-${this.account}-${this.region}`,
      removalPolicy: retainPersistent ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: !retainPersistent,
      lifecycleRules: [{
        id: 'ExpireUnpromotedTaskAttempts',
        prefix: 'task-attempts/',
        expiration: cdk.Duration.days(7),
      }, {
        // Issue #321: an `abandoned` object-deletion manifest that reaches its
        // 90-day window is archived by the Service to
        // `object-deletion-archive/<yyyy>/<mm>/<manifest_id>.json` in the bucket
        // the row recorded (or this wardrobe bucket when that bucket is
        // unreachable) before the row is deleted. The keys therefore outlive the
        // record by a stated year instead of an unbounded keep.
        id: 'ExpireObjectDeletionArchive',
        prefix: 'object-deletion-archive/',
        expiration: cdk.Duration.days(365),
      }],
      cors: [{
        allowedMethods: [
          s3.HttpMethods.GET,
          s3.HttpMethods.PUT,
          s3.HttpMethods.POST,
          s3.HttpMethods.DELETE,
          s3.HttpMethods.HEAD,
        ],
        allowedOrigins: ['*'],
        allowedHeaders: ['*'],
        exposedHeaders: ['ETag'],
      }],
    });

    if (stage === 'beta') {
      this.clientBucket = new s3.Bucket(this, 'AnyWearClientBucket', {
        bucketName: `beta-anywear-client-${this.account}-${this.region}`,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        autoDeleteObjects: false,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
      this.clientDistribution = new cloudfront.Distribution(this, 'AnyWearClientDistribution', {
        comment: 'beta AnyWear Client',
        defaultBehavior: {
          origin: origins.S3BucketOrigin.withOriginAccessControl(this.clientBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
        errorResponses: [
          { httpStatus: 403, responseHttpStatus: 200, responsePagePath: '/index.html', ttl: cdk.Duration.seconds(0) },
          { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html', ttl: cdk.Duration.seconds(0) },
        ],
        enableIpv6: true,
      });
      // The client distribution is part of Beta's persistent state: its
      // `*.cloudfront.net` domain must survive deleting the disposable stacks.
      this.clientDistribution.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      this.createApiDistribution();
    }

    new ssm.StringParameter(this, 'WardrobeBucketNameParam', {
      parameterName: `/anywear/${stage}/s3_bucket_name`,
      stringValue: this.wardrobeBucket.bucketName,
    });
    new ssm.StringParameter(this, 'AwsRegionParam', {
      parameterName: `/anywear/${stage}/aws_region`,
      stringValue: this.region,
    });
    this.qWeatherApiKeySecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'QWeatherApiKeySecret',
      `/anywear/${stage}/qweather_api_key`,
    );
    const qWeatherApiHost = props.qWeatherApiHost || DEFAULT_QWEATHER_API_HOST;
    new ssm.StringParameter(this, 'QWeatherApiHostParam', {
      parameterName: `/anywear/${stage}/qweather_api_host`,
      stringValue: qWeatherApiHost,
    });

    // The imported stage pipeline role is mutable here: Platform owns its grants.
    // The retired phase used to make the Beta import immutable so a "retired"
    // Platform template wrote no policies; the phase is gone (#382), the live Base
    // was always the mutable `roles-added` shape, and this import must keep
    // synthesizing that same shape.
    const pipelineRole = iam.Role.fromRoleName(
      this,
      'GitHubActionsPipelineRole',
      `${stage}-github-actions-pipeline-role`,
    );
    this.wardrobeBucket.grantReadWrite(pipelineRole);
    if (this.clientBucket && this.clientDistribution) {
      this.clientBucket.grantReadWrite(pipelineRole);
      pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [this.clientDistribution.distributionArn],
      }));
    }
    this.repository.grantPullPush(pipelineRole);
    pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:DescribeStacks', 'ec2:DescribeManagedPrefixLists', 'ecr:DescribeImages'],
      resources: ['*'],
    }));

    if (isNonProd) {
      this.userPool.grant(
        pipelineRole,
        'cognito-idp:AdminConfirmSignUp',
        'cognito-idp:AdminCreateUser',
        'cognito-idp:AdminDeleteUser',
        'cognito-idp:GetUser',
        'cognito-idp:AdminSetUserPassword',
      );
    }
    if (stage === 'beta') {
      this.userPool.grant(
        pipelineRole,
        'cognito-idp:AdminUpdateUserAttributes',
        'cognito-idp:AdminGetUser',
        'cognito-idp:AdminInitiateAuth',
      );
    }

    if (this.vpc) {
      this.database = new rds.DatabaseCluster(this, 'AnyWearDatabase', {
        engine: rds.DatabaseClusterEngine.auroraPostgres({
          version: rds.AuroraPostgresEngineVersion.VER_17_7,
        }),
        writer: rds.ClusterInstance.serverlessV2('writer'),
        serverlessV2MinCapacity: stage === 'beta' ? 0 : 0.5,
        serverlessV2MaxCapacity: 2,
        serverlessV2AutoPauseDuration: stage === 'beta' ? cdk.Duration.minutes(5) : undefined,
        storageEncrypted: true,
        vpc: this.vpc,
        vpcSubnets: { subnetType: isBeta ? ec2.SubnetType.PRIVATE_ISOLATED : ec2.SubnetType.PRIVATE_WITH_EGRESS },
        defaultDatabaseName: 'anywear',
        backup: {
          retention: cdk.Duration.days(isProd ? 35 : 7),
          preferredWindow: '16:00-16:30',
        },
        // Issue #166: Beta's Aurora data is persistent state. Retain sets both
        // `DeletionPolicy` and `UpdateReplacePolicy`, so a Base update can never
        // delete the cluster (which has deletion protection on anyway).
        removalPolicy: retainPersistent ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
        // Aurora has no instance-level deletion protection; the cluster carries
        // it, and the production writer instance's DeletionPolicy follows the
        // cluster removal policy.
        deletionProtection: true,
      });
      cdk.Validations.of(this.database).acknowledge({
        id: 'CloudFormation-Validate::W9008',
        reason: 'Aurora DB instances inherit StorageEncrypted from the encrypted DB cluster.',
      });

      const clusterName = `${stage}-anywear`;
      this.cluster = new ecs.Cluster(this, 'Cluster', {
        clusterName,
        vpc: this.vpc,
        containerInsightsV2: ecs.ContainerInsights.ENABLED,
      });
      if (stage === 'beta') {
        // Apply retention to the AWS-managed group without adopting or replacing it.
        new logs.LogRetention(this, 'ContainerInsightsLogRetention', {
          logGroupName: `/aws/ecs/containerinsights/${clusterName}/performance`,
          retention: logs.RetentionDays.TWO_WEEKS,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
      }
      this.apiSecurityGroup = new ec2.SecurityGroup(this, 'ApiSecurityGroup', {
        vpc: this.vpc,
        allowAllOutbound: true,
        description: 'Ingress is allowed only from the AnyWear ALB',
      });
      this.workerSecurityGroup = new ec2.SecurityGroup(this, 'WorkerSecurityGroup', {
        vpc: this.vpc,
        allowAllOutbound: true,
        description: 'AnyWear private worker egress and database access',
      });
      this.oneShotSecurityGroup = new ec2.SecurityGroup(this, 'OneShotSecurityGroup', {
        vpc: this.vpc,
        allowAllOutbound: true,
        description: 'Migration and deployment verification task egress',
      });
      this.loadBalancerSecurityGroup = new ec2.SecurityGroup(this, 'LoadBalancerSecurityGroup', {
        vpc: this.vpc,
        allowAllOutbound: true,
        description: 'CloudFront origin-facing ingress only',
      });
      this.apiSecurityGroup.addIngressRule(this.loadBalancerSecurityGroup, ec2.Port.tcp(3000), 'ALB to API');
      this.database.connections.allowFrom(this.apiSecurityGroup, ec2.Port.tcp(5432), 'API to PostgreSQL');
      this.database.connections.allowFrom(this.workerSecurityGroup, ec2.Port.tcp(5432), 'Worker to PostgreSQL');
      this.database.connections.allowFrom(this.oneShotSecurityGroup, ec2.Port.tcp(5432), 'One-shot tasks to PostgreSQL');
      this.database.connections.allowFrom(syncLambda, ec2.Port.tcp(5432));
      this.database.secret?.grantRead(syncLambda);
      syncLambda.addEnvironment('DB_SECRET_ARN', this.database.secret?.secretArn || '');
      syncLambda.addEnvironment('DB_HOST', this.database.clusterEndpoint.hostname);
      syncLambda.addEnvironment('DB_PORT', this.database.clusterEndpoint.port.toString());
      syncLambda.addEnvironment('DB_NAME', 'anywear');

      this.migrationTaskRole = new iam.Role(this, 'MigrationTaskRole', {
        roleName: `${stage}-anywear-migration-task`,
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      });
      this.verificationTaskRole = new iam.Role(this, 'VerificationTaskRole', {
        roleName: `${stage}-anywear-verification-task`,
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      });
      this.oneShotExecutionRole = new iam.Role(this, 'OneShotExecutionRole', {
        roleName: `${stage}-anywear-one-shot-execution`,
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      });
      this.oneShotExecutionRole.addManagedPolicy(
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      );
      this.repository.grantPull(this.oneShotExecutionRole);
      this.database.secret?.grantRead(this.migrationTaskRole);
      this.database.secret?.grantRead(this.verificationTaskRole);
      if (stage === 'beta') {
        this.lifecycleTaskRole = new iam.Role(this, 'LifecycleTaskRole', {
          roleName: 'beta-anywear-lifecycle-task',
          assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        this.database.secret?.grantRead(this.lifecycleTaskRole);
        this.cleanupTaskRole = new iam.Role(this, 'CleanupTaskRole', {
          roleName: 'beta-anywear-tester-cleanup-task', assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        this.database.secret?.grantRead(this.cleanupTaskRole);
        this.cleanupTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility'],
          // Issue #7 adds the third durable task family's dead-letter queue; the
          // cleanup sweep drains every family's dead letters under the one task role.
          resources: [this.vtoDeadLetterQueue.queueArn, this.autoTaggingDeadLetterQueue.queueArn,
            this.imageDerivativesDeadLetterQueue.queueArn],
        }));
        // Issue #217: the versioned cleanup operation's `cleanupTesterRecords`
        // deletes each captured user's objects under `wearable-items/<sub>/`
        // and `base-photos/<sub>/` before it removes their rows; the task
        // definition already passes `S3_BUCKET_NAME` as the wardrobe bucket.
        // Issue #311 extends the same run-level cleanup to the VTO result
        // objects under `outfit-generations/<sub>/` and the VTO staging
        // objects under `task-attempts/vto/<vto_id>/`. Issue #566 adds the exact
        // subject chat-attachment prefix `chat-attachments/<sub>/`, so the
        // grant names the five prefix patterns `wearable-items/*`,
        // `base-photos/*`, `outfit-generations/*`, `task-attempts/vto/*` and
        // `chat-attachments/*`. The statement stays split: delete is scoped to
        // those five prefixes, while `ListBucket` sits on the bucket ARN under
        // an `s3:prefix` condition, so a `ListObjectsV2` for any of the five
        // prefixes is admitted and a listing outside them is not.
        this.cleanupTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['s3:DeleteObject'],
          resources: [
            this.wardrobeBucket.arnForObjects('wearable-items/*'),
            this.wardrobeBucket.arnForObjects('base-photos/*'),
            this.wardrobeBucket.arnForObjects('outfit-generations/*'),
            this.wardrobeBucket.arnForObjects('task-attempts/vto/*'),
            this.wardrobeBucket.arnForObjects('chat-attachments/*'),
          ],
        }));
        this.cleanupTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [this.wardrobeBucket.bucketArn],
          conditions: { StringLike: { 's3:prefix': ['wearable-items/*', 'base-photos/*', 'outfit-generations/*',
            'task-attempts/vto/*', 'chat-attachments/*'] } },
        }));
        new cdk.CfnOutput(this, 'CleanupTaskRoleArn', { value: this.cleanupTaskRole.roleArn });
        this.lifecycleTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:PutParameter'],
          resources: betaAdmissionParameters.map((parameter) => parameter.parameterArn),
        }));
        this.lifecycleTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['sqs:GetQueueAttributes'],
          resources: [
            this.vtoQueue.queueArn, this.autoTaggingQueue.queueArn,
            this.vtoDeadLetterQueue.queueArn, this.autoTaggingDeadLetterQueue.queueArn,
          ],
        }));
        this.lifecycleTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility'],
          resources: [this.vtoDeadLetterQueue.queueArn, this.autoTaggingDeadLetterQueue.queueArn],
        }));
        // Issue #321: the `rearm-object-deletion` one-shot runs on this existing
        // role and its one drain pass issues a `HeadBucket` probe, one `HeadObject`
        // per key and, where a key must go, one `DeleteObject` against the bucket
        // the manifest recorded. `HeadBucket` requires `s3:ListBucket` and carries
        // no `s3:prefix`, so the ListBucket grant must be unconditional on the
        // bucket ARN: a conditioned grant would deny the probe against the stage's
        // own wardrobe bucket and turn the pass into `recorded_bucket_unreachable`.
        // The object statement stays scoped to the `outfit-generations/*` object
        // ARNs, so no bucket-wide write is granted. IAM can name only this stage's
        // wardrobe bucket, so a manifest recorded against any other bucket fails the
        // probe with `AccessDenied`, is recorded `recorded_bucket_unreachable` and
        // is retained: that fail-closed behaviour is the bucket-first proof, not a
        // widened grant.
        this.lifecycleTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:DeleteObject'],
          resources: [this.wardrobeBucket.arnForObjects('outfit-generations/*')],
        }));
        this.lifecycleTaskRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [this.wardrobeBucket.bucketArn],
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:ListTasks'],
          resources: ['*'],
          conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn } },
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['iam:PassRole'],
          resources: [this.lifecycleTaskRole.roleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
        }));
        const regionCondition = { StringEquals: { 'aws:RequestedRegion': this.region } };
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['cloudformation:ListStackResources'],
          resources: [this.stackId],
          conditions: regionCondition,
        }));
        const ownedFunctionNames = ['beta-anywear-pre-sign-up', 'beta-anywear-post-confirmation-sync',
          'beta-anywear-e2e-test-control', 'AnyWearPlatformStack-beta-*'];
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['logs:PutRetentionPolicy'],
          resources: ownedFunctionNames.map((name) => `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${name}:*`),
          conditions: regionCondition,
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['lambda:GetFunction'],
          resources: ownedFunctionNames.map((name) => `arn:aws:lambda:${this.region}:${this.account}:function:${name}`),
          conditions: regionCondition,
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['logs:DescribeLogGroups'],
          resources: ['*'],
          conditions: regionCondition,
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['rds:DescribeDBClusters', 'rds:DescribeEvents', 'cloudwatch:GetMetricStatistics'],
          resources: ['*'],
          conditions: regionCondition,
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:ListTaskDefinitions', 'ecs:DescribeTaskDefinition'],
          resources: ['*'],
          conditions: regionCondition,
        }));
        new cdk.CfnOutput(this, 'LifecycleTaskRoleArn', { value: this.lifecycleTaskRole.roleArn });
      }
      this.oneShotLogGroup = new logs.LogGroup(this, 'OneShotLogGroup', {
        logGroupName: `/anywear/${stage}/one-shot`,
        retention: isProd ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.TWO_WEEKS,
        removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
      // The live role carries a third statement that the synthesized policy lost:
      // while the release slice was synthesized in this app, `AwsLogDriver.bind()`
      // appended the awslogs grant for the one-shot task definitions to this
      // Platform role. The Workload now imports the role and cannot mutate it, so
      // the live statement is restored explicitly here, in the live statement order
      // (after the ECR pull grant and authorization-token statements). Reference the
      // log group's CloudFormation `Arn` attribute instead of a hand-written literal:
      // it renders with the live grant's trailing `:*`, so the two cannot drift.
      this.oneShotExecutionRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [(this.oneShotLogGroup.node.defaultChild as logs.CfnLogGroup).attrArn],
      }));

      // Issue #415: the second sealed-artifact identity's persistent Platform
      // state. `agent-bootstrap` and the schema-journal probe run before
      // `AnyWearAgentRuntimeStack-beta` exists, and the repository, the DSN secret
      // container, the security group and the three one-shot task roles must
      // outlive `stop-runtime`, so they live in the persistent stack rather than in
      // either disposable one. No ECS service or task definition is created here:
      // the agent's compute belongs to the agent stack, and the three one-shot task
      // definitions are registered by `deploy-agent` at run time and retired in the
      // same run.
      if (stage === 'beta') {
        this.agentRepository = new ecr.Repository(this, 'AgentRepository', {
          // The second identity is its own repository: a client/tag collision with
          // `beta-anywear-service` would be impossible to reason about, and
          // `stop-runtime` must not be able to delete the images an agent release
          // names.
          repositoryName: 'anywear-agent',
          imageTagMutability: ecr.TagMutability.IMMUTABLE,
          imageScanOnPush: true,
          removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        this.agentDatabaseSecret = new secretsmanager.Secret(this, 'AgentDatabaseSecret', {
          // The container platform owns and keeps, plus the one value only Platform
          // can know: the Aurora writer endpoint. `agent-bootstrap` has exactly two
          // inputs (the master secret's ARN and this ARN), and the task definitions
          // must carry no host/port/user/password/DSN, so the endpoint has to live
          // here. The initial value carries `host`/`port`/`dbname`/`engine` and no
          // credentials; bootstrap reads that endpoint, generates the credentials,
          // creates the database and role, and rewrites the secret with all six
          // members, keeping the existing password on a re-run. Platform therefore
          // stays the creator of the container and `agent-bootstrap` the only writer
          // of the credentials.
          secretName: '/anywear/beta/agent_database',
          description: 'AnyWear agent database endpoint and login; the endpoint is Platform-set and the credentials are written by agent-bootstrap',
          secretObjectValue: {
            host: cdk.SecretValue.unsafePlainText(this.database.clusterEndpoint.hostname),
            port: cdk.SecretValue.unsafePlainText(this.database.clusterEndpoint.port.toString()),
            dbname: cdk.SecretValue.unsafePlainText('anywear_agent'),
            engine: cdk.SecretValue.unsafePlainText('postgres'),
          },
          removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        this.agentSecurityGroup = new ec2.SecurityGroup(this, 'AgentSecurityGroup', {
          vpc: this.vpc,
          allowAllOutbound: true,
          description: 'AnyWear agent ingress from the shared ALB and Aurora access',
        });
        this.database.connections.allowFrom(this.agentSecurityGroup, ec2.Port.tcp(5432), 'Agent to PostgreSQL');
        // The agent service registers itself into the Runtime-owned target group,
        // which forwards to this port; the rule lives with the group Platform owns
        // so the agent stack only imports the id.
        this.agentSecurityGroup.addIngressRule(this.loadBalancerSecurityGroup, ec2.Port.tcp(3000), 'ALB to agent');
        this.agentBootstrapTaskRole = new iam.Role(this, 'AgentBootstrapTaskRole', {
          roleName: 'beta-anywear-agent-bootstrap-task',
          assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        this.agentVerifyTaskRole = new iam.Role(this, 'AgentVerifyTaskRole', {
          roleName: 'beta-anywear-agent-verify-task',
          assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        this.agentMigrateTaskRole = new iam.Role(this, 'AgentMigrateTaskRole', {
          roleName: 'beta-anywear-agent-migrate-task',
          assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        this.agentExecutionRole = new iam.Role(this, 'AgentExecutionRole', {
          roleName: 'beta-anywear-agent-oneshot-execution',
          assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        });
        this.agentExecutionRole.addManagedPolicy(
          iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
        );
        // The execution role pulls only the agent repository and writes only the
        // one-shot log group; the agent service's own execution role is created in
        // the agent stack.
        this.agentRepository.grantPull(this.agentExecutionRole);
        this.agentExecutionRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: [(this.oneShotLogGroup.node.defaultChild as logs.CfnLogGroup).attrArn],
        }));
        // `agent-bootstrap` is the only agent task family holding the Aurora master
        // credential, and it is the only writer of the agent secret's value. The
        // probe and the migration read that one secret and nothing else.
        this.database.secret?.grantRead(this.agentBootstrapTaskRole);
        this.agentDatabaseSecret.grantRead(this.agentBootstrapTaskRole);
        this.agentDatabaseSecret.grantWrite(this.agentBootstrapTaskRole);
        this.agentDatabaseSecret.grantRead(this.agentVerifyTaskRole);
        this.agentDatabaseSecret.grantRead(this.agentMigrateTaskRole);
      }

      pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: stage === 'beta' ? ['ecs:RunTask', 'ecs:DescribeTasks', 'ecs:DescribeServices'] : [
          'ecs:RegisterTaskDefinition',
          'ecs:DeregisterTaskDefinition',
          'ecs:RunTask',
          'ecs:DescribeTasks',
          'ecs:DescribeServices',
        ],
        resources: ['*'],
      }));
      pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [
          this.migrationTaskRole.roleArn,
          this.verificationTaskRole.roleArn,
          this.oneShotExecutionRole.roleArn,
        ],
        ...(stage === 'beta' ? { conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } } } : {}),
      }));
      if (stage === 'beta') {
        const taskDefinitionArn = (family: string) => this.formatArn({
          service: 'ecs', resource: 'task-definition', resourceName: `${family}:*`,
          arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
        });
        const oneShotFamilies = ['migrate', 'verify', 'lifecycle', 'tester-cleanup', 'task-audit'];
        const oneShotDefinitions = oneShotFamilies.map((purpose) => taskDefinitionArn(`beta-anywear-${purpose}`));
        const evidenceFamilies = ['migrate', 'verify', 'lifecycle', 'lifecycle-fixture'];
        const costDefinitions = [taskDefinitionArn('beta-anywear-lifecycle-fixture'),
          ...evidenceFamilies.map((purpose) => taskDefinitionArn(`beta-anywear-${purpose}-evidence-*`))];
        const nonpaidDefinition = taskDefinitionArn('beta-anywear-nonpaid-*');
        const regionCondition = { StringEquals: { 'aws:RequestedRegion': this.region } };
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:RegisterTaskDefinition'], resources: oneShotDefinitions,
          conditions: regionCondition,
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:RegisterTaskDefinition'], resources: [nonpaidDefinition],
          conditions: { ...regionCondition, StringLike: { 'aws:RequestTag/anywear-runtime-run-scope': '?*' } },
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:RegisterTaskDefinition'], resources: costDefinitions,
          conditions: { ...regionCondition, StringLike: { 'aws:RequestTag/anywear-lifecycle-evidence-run-scope': '?*' } },
        }));
        // These exact grants need a managed policy to fit the role's aggregate inline quota.
        new iam.ManagedPolicy(this, 'BetaPipelineTaskEvidencePolicy', {
          roles: [pipelineRole],
          statements: [
            new iam.PolicyStatement({
              actions: ['ecs:TagResource'], resources: [...oneShotDefinitions, nonpaidDefinition, ...costDefinitions],
              conditions: { StringEquals: { ...regionCondition.StringEquals, 'ecs:CreateAction': 'RegisterTaskDefinition' } },
            }),
            new iam.PolicyStatement({
              actions: ['ecs:ListTagsForResource'], resources: [
                ...oneShotDefinitions, nonpaidDefinition, ...costDefinitions,
                taskDefinitionArn('beta-anywear-worker'), taskDefinitionArn('beta-anywear-api'),
              ],
            }),
            new iam.PolicyStatement({
              actions: ['logs:GetLogEvents'], resources: [...oneShotFamilies, 'lifecycle-fixture',
                ...evidenceFamilies.map((purpose) => `${purpose}-evidence-*`)].map((purpose) => this.formatArn({
                service: 'logs', resource: 'log-group', resourceName: `/anywear/beta/one-shot:log-stream:beta-anywear-${purpose}/OneShot/*`,
                arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
              })), conditions: regionCondition,
            }),
          ],
        });
        // ECS does not support resource or tag scoping for these actions.
        // Deregistration was already granted; the runtime adapter must prove exact ownership.
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:DeregisterTaskDefinition',
            'application-autoscaling:DescribeScalableTargets', 'application-autoscaling:DescribeScalingPolicies',
            'application-autoscaling:DescribeScheduledActions'],
          resources: ['*'], conditions: regionCondition,
        }));
        const serviceArn = (name: string) => this.formatArn({
          service: 'ecs', resource: 'service', resourceName: `beta-anywear/beta-anywear-${name}`,
          arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
        });
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:UpdateService'], resources: [serviceArn('api')],
          conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn },
            ArnLikeIfExists: { 'ecs:task-definition': taskDefinitionArn('beta-anywear-api') } },
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:UpdateService'], resources: [serviceArn('worker')],
          conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn },
            ArnLike: { 'ecs:task-definition': [taskDefinitionArn('beta-anywear-worker'), nonpaidDefinition] } },
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ecs:StopTask'], resources: [this.formatArn({
            service: 'ecs', resource: 'task', resourceName: 'beta-anywear/*', arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
          })], conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn } },
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['iam:PassRole'], resources: ['task', 'execution'].map((purpose) => this.formatArn({
            service: 'iam', region: '', resource: 'role', resourceName: `beta-anywear-worker-${purpose}`,
            arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
          })), conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['logs:FilterLogEvents'], resources: ['api', 'worker'].map((purpose) => this.formatArn({
            service: 'logs', resource: 'log-group', resourceName: `/anywear/beta/${purpose}:*`,
            arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
          })),
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['sqs:GetQueueAttributes'], resources: [this.vtoQueue.queueArn, this.autoTaggingQueue.queueArn,
            this.vtoDeadLetterQueue.queueArn, this.autoTaggingDeadLetterQueue.queueArn],
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['sqs:ReceiveMessage', 'sqs:ChangeMessageVisibility'], resources: [this.autoTaggingDeadLetterQueue.queueArn],
        }));
        pipelineRole.addToPrincipalPolicy(new iam.PolicyStatement({
          actions: ['ssm:GetParameter'], resources: betaAdmissionParameters.map((parameter) => parameter.parameterArn),
        }));
      }
    }

    let testControlVersion: lambda.IVersion | undefined;
    if (stage === 'beta') {
      if (!this.vpc || !this.database) {
        throw new Error('The Beta e2e test-control function requires the Platform VPC and database');
      }
      // Issue #566: the one Beta-only provisioning function. It is invoked only
      // through its published immutable version ARN; the handler verifies the
      // requested subject/email against the Beta pool and synchronizes the user
      // row. The VPC/secret/Aurora wiring is the same persistent pattern as the
      // post-confirmation trigger; its role gets only the narrow read grants
      // below, with no S3, cleanup or Cognito mutation authority.
      // The Beta Private tier is the one the Egress stack NAT-routes while the
      // environment runs; the Isolated tier has no NAT route and no Cognito or
      // Secrets Manager endpoints, so the handler's AdminGetUser and secret read
      // must stay in the Private group only.
      const testControlFunction = new lambdaNodejs.NodejsFunction(this, 'E2eTestControlLambda', {
        functionName: 'beta-anywear-e2e-test-control',
        runtime: lambda.Runtime.NODEJS_24_X,
        code: lambda.Code.fromAsset(props.artifactInputs.lambdas['e2e-test-control'].path),
        handler: 'index.handler',
        vpc: this.vpc,
        vpcSubnets: { subnetGroupName: 'Private' },
        environment: {
          STAGE: 'beta',
          COGNITO_USER_POOL_ID: this.userPool.userPoolId,
          DB_SECRET_ARN: this.database.secret?.secretArn || '',
          DB_HOST: this.database.clusterEndpoint.hostname,
          DB_PORT: this.database.clusterEndpoint.port.toString(),
          DB_NAME: 'anywear',
        },
        timeout: cdk.Duration.seconds(30),
      });
      this.setLambdaLogRetention(testControlFunction, logs.RetentionDays.TWO_WEEKS);
      this.database.connections.allowFrom(testControlFunction, ec2.Port.tcp(5432), 'E2E test control to PostgreSQL');
      this.database.secret?.grantRead(testControlFunction);
      this.userPool.grant(testControlFunction, 'cognito-idp:AdminGetUser');
      // `currentVersion` derives the version resource's logical id from the
      // function configuration, including the sealed bundle asset, so a new
      // bundle publishes a new immutable version instead of silently keeping a
      // stale one. The output is the published version ARN, never `$LATEST`.
      testControlVersion = testControlFunction.currentVersion;
      new cdk.CfnOutput(this, 'E2eTestControlVersionArn', { value: testControlVersion.functionArn });
    }

    if (stage === 'beta') {
      grantBetaDedicatedRoles(this, { platform: this, preSignUpLambda: preSignUpLambda!, syncLambda,
        testControlVersion: testControlVersion! });
    }

    if (stage === 'beta') {
      this.createCustomResourceLogGroups(logs.RetentionDays.TWO_WEEKS);
      // Publish the Beta stage-base SSM contract from the resources above.
      new StageContract(this, 'StageContract', { platform: this });
    }

    new cdk.CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'WardrobeBucketName', { value: this.wardrobeBucket.bucketName });
    if (this.clientBucket && this.clientDistribution) {
      new cdk.CfnOutput(this, 'ClientBucketName', { value: this.clientBucket.bucketName });
      new cdk.CfnOutput(this, 'ClientDistributionId', { value: this.clientDistribution.distributionId });
      new cdk.CfnOutput(this, 'ClientDistributionDomainName', { value: this.clientDistribution.distributionDomainName });
      new cdk.CfnOutput(this, 'ClientBaseUrl', { value: `https://${this.clientDistribution.distributionDomainName}` });
    }
    new cdk.CfnOutput(this, 'ServiceRepositoryUri', { value: this.repository.repositoryUri });
    new cdk.CfnOutput(this, 'ServiceRepositoryName', { value: this.repository.repositoryName });
    // Issue #415: the second sealed-artifact identity's persistent identity. The
    // five values are published as stage-contract SSM parameters as well; these
    // outputs are the same values in the form the one-shot launcher reads.
    if (this.agentRepository && this.agentDatabaseSecret && this.agentSecurityGroup) {
      new cdk.CfnOutput(this, 'AgentRepositoryArn', { value: this.agentRepository.repositoryArn });
      new cdk.CfnOutput(this, 'AgentRepositoryName', { value: this.agentRepository.repositoryName });
      new cdk.CfnOutput(this, 'AgentRepositoryUri', { value: this.agentRepository.repositoryUri });
      new cdk.CfnOutput(this, 'AgentDatabaseSecretArn', { value: this.agentDatabaseSecret.secretArn });
      new cdk.CfnOutput(this, 'AgentSecurityGroupId', { value: this.agentSecurityGroup.securityGroupId });
      // The three one-shot task roles and the one agent execution role are Platform
      // resources the launcher passes to `ecs register-task-definition`; they are
      // outputs rather than stage-contract names because the operation reads them
      // from the stack it already reads for the repository and the secret.
      new cdk.CfnOutput(this, 'AgentBootstrapTaskRoleArn', { value: this.agentBootstrapTaskRole!.roleArn });
      new cdk.CfnOutput(this, 'AgentVerifyTaskRoleArn', { value: this.agentVerifyTaskRole!.roleArn });
      new cdk.CfnOutput(this, 'AgentMigrateTaskRoleArn', { value: this.agentMigrateTaskRole!.roleArn });
      new cdk.CfnOutput(this, 'AgentExecutionRoleArn', { value: this.agentExecutionRole!.roleArn });
    }
    new cdk.CfnOutput(this, 'VtoQueueUrl', { value: this.vtoQueue.queueUrl });
    new cdk.CfnOutput(this, 'AutoTaggingQueueUrl', { value: this.autoTaggingQueue.queueUrl });
    // Issue #7: the third durable task family's queue URL is published on every
    // stage like the two above; the dead-letter URL joins the Beta-only pair.
    new cdk.CfnOutput(this, 'ImageDerivativesQueueUrl', { value: this.imageDerivativesQueue.queueUrl });
    if (stage === 'beta') {
      new cdk.CfnOutput(this, 'VtoDlqUrl', { value: this.vtoDeadLetterQueue.queueUrl });
      new cdk.CfnOutput(this, 'AutoTaggingDlqUrl', { value: this.autoTaggingDeadLetterQueue.queueUrl });
      new cdk.CfnOutput(this, 'ImageDerivativesDlqUrl', { value: this.imageDerivativesDeadLetterQueue.queueUrl });
    }
    if (this.database && this.cluster && this.oneShotSecurityGroup && this.migrationTaskRole && this.verificationTaskRole && this.oneShotExecutionRole && this.oneShotLogGroup) {
      new cdk.CfnOutput(this, 'DatabaseEndpoint', { value: this.database.clusterEndpoint.socketAddress });
      new cdk.CfnOutput(this, 'DatabaseHost', { value: this.database.clusterEndpoint.hostname });
      new cdk.CfnOutput(this, 'DatabasePort', { value: this.database.clusterEndpoint.port.toString() });
      new cdk.CfnOutput(this, 'DatabaseName', { value: 'anywear' });
      new cdk.CfnOutput(this, 'DatabaseSecretArn', { value: this.database.secret?.secretArn ?? '' });
      new cdk.CfnOutput(this, 'EcsClusterName', { value: this.cluster.clusterName });
      new cdk.CfnOutput(this, 'OneShotSecurityGroupId', { value: this.oneShotSecurityGroup.securityGroupId });
      new cdk.CfnOutput(this, 'MigrationTaskRoleArn', { value: this.migrationTaskRole.roleArn });
      new cdk.CfnOutput(this, 'VerificationTaskRoleArn', { value: this.verificationTaskRole.roleArn });
      new cdk.CfnOutput(this, 'OneShotExecutionRoleArn', { value: this.oneShotExecutionRole.roleArn });
      new cdk.CfnOutput(this, 'OneShotLogGroupName', { value: this.oneShotLogGroup.logGroupName });
      new cdk.CfnOutput(this, 'PrivateSubnetIds', {
        value: cdk.Fn.join(',', this.privateSubnets().map((subnet) => subnet.subnetId)),
      });
      if (isBeta) this.createEgressExports();
    }
    if (this.apiDistribution) {
      new cdk.CfnOutput(this, 'ApiDistributionId', { value: this.apiDistribution.attrId });
      new cdk.CfnOutput(this, 'ApiDistributionDomainName', { value: this.apiDistribution.attrDomainName });
      new cdk.CfnOutput(this, 'ApiBaseUrl', { value: `https://${this.apiDistribution.attrDomainName}` });
    }
  }

  // The Beta Private tier carries the workload and the Aurora cluster. Both it
  // and the dedicated Isolated tier are `PRIVATE_ISOLATED` in the Base template;
  // the Egress stack adds the NAT routes to this tier while it exists. Selecting
  // by subnet-group name keeps the published `private_subnet_ids` stable instead
  // of falling back to every isolated subnet.
  private privateSubnets(): ec2.ISubnet[] {
    const vpc = this.vpc!;
    return this.stageName === 'beta'
      ? vpc.selectSubnets({ subnetGroupName: 'Private' }).subnets
      : vpc.privateSubnets;
  }

  // The Base-owned network ids the disposable Egress stack imports. Base keeps
  // each subnet's route table and association (one association per subnet); the
  // exports let Egress add only its default routes and S3 gateway endpoint into
  // those existing tables. They are plain CloudFormation exports, not stage
  // contract parameters, so the 36/35/1 contract is unchanged and `deploy-egress`
  // still synthesizes only the Egress stack.
  private createEgressExports(): void {
    const vpc = this.vpc;
    if (!vpc) throw new Error('The Beta Egress exports require the Base VPC');
    const privateSubnets = this.privateSubnets();
    if (privateSubnets.length !== BASE_EXPORTS.privateRouteTableIds.length) {
      throw new Error(`The Beta Egress export contract requires ${BASE_EXPORTS.privateRouteTableIds.length} Private subnets, found ${privateSubnets.length}`);
    }
    if (vpc.publicSubnets.length === 0) throw new Error('The Beta Egress exports require a public subnet for the NAT gateway');
    new cdk.CfnOutput(this, 'BaseVpcIdExport', { value: vpc.vpcId, exportName: BASE_EXPORTS.vpcId });
    new cdk.CfnOutput(this, 'BaseNatSubnetIdExport', { value: vpc.publicSubnets[0].subnetId, exportName: BASE_EXPORTS.natSubnetId });
    for (const [index, subnet] of privateSubnets.entries()) {
      new cdk.CfnOutput(this, `BasePrivateRouteTable${index + 1}IdExport`, {
        value: subnet.routeTable.routeTableId, exportName: BASE_EXPORTS.privateRouteTableIds[index],
      });
    }
  }

  // The Beta API distribution. Issue #166 moved this resource out of the Runtime
  // stack with a one-time CloudFormation stack refactor. The config is the live
  // recorded shape: the pinned logical ID, the literal origin id the live resource
  // uses and the `ApiOriginDomainName` stack parameter as the origin DNS name
  // (issue #254). The parameter carries the live ALB `ApiLoadBalancerDnsName` the
  // deployment supplies, so a Runtime deploy can repoint the edge by writing that
  // one parameter while the template, the distribution id and its domain stay
  // unchanged. A same-stack `Fn::GetAtt` origin is what made the resource
  // unmovable, so none of the origin may be resolved through another resource
  // here.
  private createApiDistribution(): void {
    const identity = API_DISTRIBUTION_IDENTITY;
    // Issue #254: no default. A Base deploy must state the live load-balancer DNS
    // name, so the requirement moved from synthesis to deploy time; the same guard
    // the context value carried is now the parameter's `allowedPattern`.
    const apiOriginDomainName = new cdk.CfnParameter(this, 'ApiOriginDomainName', {
      type: 'String',
      description: 'The live API load-balancer DNS name the Beta API CloudFront distribution points at (the ApiLoadBalancerDnsName output of AnyWearRuntimeStack-beta).',
      constraintDescription: 'must be a DNS name such as beta-anywear-api-0123456789.ap-east-1.elb.amazonaws.com',
      allowedPattern: '^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$',
    });
    this.apiDistribution = new cloudfront.CfnDistribution(this, 'ApiDistribution', {
      distributionConfig: {
        comment: identity.comment,
        enabled: true,
        httpVersion: 'http2and3',
        ipv6Enabled: true,
        defaultCacheBehavior: {
          targetOriginId: identity.originId,
          viewerProtocolPolicy: 'redirect-to-https',
          allowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
          cachePolicyId: identity.defaultCachePolicyId,
          originRequestPolicyId: identity.originRequestPolicyId,
          compress: false,
        },
        origins: [{
          id: identity.originId,
          domainName: apiOriginDomainName.valueAsString,
          customOriginConfig: {
            httpPort: 80,
            originProtocolPolicy: 'http-only',
            originSslProtocols: ['TLSv1.2'],
            originReadTimeout: 60,
            originKeepaliveTimeout: 60,
          },
          originCustomHeaders: [{
            headerName: identity.originVerifyHeaderName,
            headerValue: `{{resolve:secretsmanager:${identity.originVerifySecretArn}:SecretString:::}}`,
          }],
        }],
      },
    });
    // Pinning the destination logical ID is what makes Base's first post-move
    // deploy adopt the moved distribution instead of replacing it (a replacement
    // would assign a new distribution ID and domain).
    this.apiDistribution.overrideLogicalId(identity.logicalId);
    this.apiDistribution.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
  }

  private setLambdaLogRetention(functionResource: lambda.Function, retention: logs.RetentionDays): void {
    const logGroup = functionResource.node.tryFindChild('LogGroup');
    if (!logGroup) {
      new logs.LogGroup(functionResource, 'LogGroup', {
        logGroupName: `/aws/lambda/${functionResource.functionName}`,
        retention,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      return;
    }
    if (!(logGroup.node.defaultChild instanceof logs.CfnLogGroup)) {
      throw new Error(`Expected CDK-managed log group for ${functionResource.node.path}`);
    }
    logGroup.node.defaultChild.retentionInDays = retention;
  }

  private createCustomResourceLogGroups(retention: logs.RetentionDays): void {
    for (const provider of this.node.children.filter((child) => child.node.id.includes('CustomResourceProvider'))) {
      const handler = provider.node.tryFindChild('Handler');
      if (!(handler instanceof cdk.CfnResource)) {
        continue;
      }
      new logs.LogRetention(this, `${provider.node.id}LogRetention`, {
        logGroupName: cdk.Fn.join('', ['/aws/lambda/', handler.ref]),
        retention,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    }
  }
}
