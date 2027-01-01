import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { PlatformStack } from './platform-stack';

// Trust is created in Foundation. Importing by physical name avoids introducing
// new Foundation/Platform exports or changing existing cross-stack references.
export function grantBetaDedicatedRoles(stack: cdk.Stack, props: {
  platform: PlatformStack;
  preSignUpLambda: lambda.Function;
  syncLambda: lambda.Function;
  // Issue #566: the published version of the Beta-only provisioning function.
  // The E2E qualification role may invoke exactly that version, never the
  // unqualified function or `$LATEST`.
  testControlVersion: lambda.IVersion;
}): void {
  const p = props.platform;
  if (!p.cluster || !p.migrationTaskRole || !p.verificationTaskRole || !p.oneShotExecutionRole || !p.lifecycleTaskRole
    || !p.clientBucket || !p.clientDistribution || !p.cleanupTaskRole
    // Issue #415: the agent's persistent Platform identity. The grants below read
    // these three; an absent one must fail here rather than silently drop a grant.
    || !p.agentRepository || !p.agentBootstrapTaskRole || !p.agentVerifyTaskRole
    || !p.agentMigrateTaskRole || !p.agentExecutionRole || !props.testControlVersion) {
    throw new Error('Dedicated Beta roles require the existing Beta platform');
  }
  const role = (id: string, name: string) => iam.Role.fromRoleName(stack, id, `beta-${name}-role`, {
    defaultPolicyName: 'DedicatedPolicy',
  });
  const deploy = role('InfraDeployRole', 'infra-deploy');
  const runtime = role('InfraRuntimeRole', 'infra-runtime');
  const data = role('ServiceDataRole', 'service-data');
  const client = role('ClientPublishRole', 'client-publish');
  const e2e = role('E2EQualificationRole', 'e2e-qualification');
  const regional = { StringEquals: { 'aws:RequestedRegion': stack.region } };
  const arn = (service: string, resource: string, resourceName: string, region = stack.region) => stack.formatArn({
    service, resource, resourceName, region,
    arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
  });
  // Issue #166: the release slice is the Infra-owned Runtime stack. These
  // read grants follow the stack identity; they do not widen any action.
  const stackArns = ['AnyWearFoundationStack', 'AnyWearPlatformStack-beta', 'AnyWearRuntimeStack-beta']
    .map((name) => arn('cloudformation', 'stack', `${name}/*`));
  const platformAndRuntime = stackArns.slice(1);
  // The tester allowlist is the only admission parameter after #213; there is no
  // mode parameter for any principal to read.
  const admissionNames = ['tester_allowlist'];
  const parameters = (names: string[]) => names.map((name) => arn('ssm', 'parameter', `anywear/beta/${name}`));
  const publicParameters = ['cognito_user_pool_id', 'cognito_client_id', 'aws_region', 's3_bucket_name', 'qweather_api_host'];
  const describeStacks = (principal: iam.IRole, resources = platformAndRuntime) => principal.addToPrincipalPolicy(
    new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources }),
  );
  const getParameters = (principal: iam.IRole, names: string[]) => principal.addToPrincipalPolicy(
    new iam.PolicyStatement({ actions: ['ssm:GetParameter', 'ssm:GetParameters'], resources: parameters(names) }),
  );
  // The Beta stage contract is published as one `/anywear/beta/` prefix. A
  // `deploy-runtime` operation reads the 39 contract names under it (the Runtime
  // conversion replaced the Base stack-output reads with the contract), and the
  // E2E qualification observer reads the same prefix when it qualifies the
  // deployed tuple. The runtime and E2E principals therefore get the prefix read:
  // it is the same two read actions as the named reads above, and no write,
  // delete or version mutation is added here or anywhere else.
  const getStageContractParameters = (principal: iam.IRole) => principal.addToPrincipalPolicy(
    new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [arn('ssm', 'parameter', 'anywear/beta/*')],
    }),
  );
  const taskDefinition = (family: string) => arn('ecs', 'task-definition', `beta-anywear-${family}:*`);
  const services = ['api', 'worker'].map((name) => arn('ecs', 'service', `beta-anywear/beta-anywear-${name}`));
  const tasks = arn('ecs', 'task', 'beta-anywear/*');
  const clusterCondition = { ArnEquals: { 'ecs:cluster': p.cluster.clusterArn } };
  const describeRuntime = (principal: iam.IRole) => {
    principal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['ecs:DescribeServices'], resources: services }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:DescribeTasks'], resources: [tasks], conditions: clusterCondition,
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:ListTasks'], resources: ['*'], conditions: clusterCondition,
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:DescribeTaskDefinition'],
      resources: ['*'], conditions: regional,
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecr:DescribeImages', 'ecr:BatchGetImage'], resources: [p.repository.repositoryArn],
    }));
  };
  const oneShots = (principal: iam.IRole, families: string[], passRoles: string[]) => {
    const definitions = families.map(taskDefinition);
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:RegisterTaskDefinition'], resources: definitions, conditions: regional,
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:TagResource'], resources: definitions,
      conditions: { StringEquals: { 'aws:RequestedRegion': stack.region, 'ecs:CreateAction': 'RegisterTaskDefinition' } },
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:RunTask'], resources: definitions, conditions: clusterCondition,
    }));
    // ECS deregistration has no supported resource scope. The reviewed helper
    // must verify exact task-family/run ownership before calling this action.
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecs:DeregisterTaskDefinition'], resources: ['*'], conditions: regional,
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'], resources: passRoles,
      conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['logs:GetLogEvents'],
      resources: families.map((family) => stack.formatArn({
        service: 'logs', resource: 'log-group', resourceName: `/anywear/beta/one-shot:log-stream:beta-anywear-${family}/OneShot/*`,
        arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
      })),
    }));
  };

  // Artifact ECR grants live in Foundation, allowing artifact publication before
  // constructing the Platform app which requires sealed inputs.

  describeStacks(client);
  getParameters(client, ['cognito_user_pool_id', 'cognito_client_id']);
  client.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:ListBucket', 's3:GetBucketLocation'], resources: [p.clientBucket.bucketArn],
  }));
  client.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], resources: [p.clientBucket.arnForObjects('*')],
  }));
  client.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'], resources: [p.clientDistribution.distributionArn],
  }));

  // Application cleanup remains Service-owned and runs only its two reviewed
  // task families. Lifecycle configuration/start/stop belongs to Infra.
  describeStacks(data);
  describeRuntime(data);
  oneShots(data, ['verify', 'tester-cleanup'], [
    p.verificationTaskRole.roleArn, p.cleanupTaskRole.roleArn, p.oneShotExecutionRole.roleArn,
  ]);
  // Issue #185: the operator cleanup's caller-side identity phase preflights the
  // captured identity with a read-only AdminGetUser and deletes exactly that
  // user from the Beta pool. No ListUsers or account-wide listing, and the fixed
  // cleanup task role stays DB/DLQ-only.
  p.userPool.grant(data, 'cognito-idp:AdminGetUser', 'cognito-idp:AdminDeleteUser');

  const billingRegion = process.env.BILLING_REGION || 'us-east-1';
  for (const principal of [deploy, runtime]) {
    // Issue #415: `migrate` runs its stack reads on the runtime session and must
    // answer the agent stack's state before it registers its one-shot, so the
    // runtime role describes that stack too. The deploy role already carries the
    // agent stack in its dedicated change-set statement.
    describeStacks(principal, principal === runtime
      ? [...stackArns, arn('cloudformation', 'stack', 'AnyWearAgentRuntimeStack-beta/*')]
      : stackArns);
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:GetTemplate', 'cloudformation:ListStackResources'], resources: stackArns,
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources'],
      resources: [arn('cloudformation', 'stack', 'AnyWearBillingStack-beta/*', billingRegion)],
    }));
    getParameters(principal, [...publicParameters, ...admissionNames, 'infra_selection', 'infra_deployment']);
    describeRuntime(principal);
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['lambda:GetFunction', 'lambda:GetFunctionConfiguration'],
      resources: [props.preSignUpLambda.functionArn, props.syncLambda.functionArn],
    }));
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['sqs:GetQueueAttributes'], resources: [p.vtoQueue.queueArn, p.autoTaggingQueue.queueArn,
        p.vtoDeadLetterQueue.queueArn, p.autoTaggingDeadLetterQueue.queueArn],
    }));
  }
  // Issue #358 step 4: the E2E role no longer observes the whole deployed surface.
  // Those seven discovery families served `infra-observation.mjs`'s full
  // resource-hash snapshot, which AnyWear-E2E removes in the same issue; the one
  // surviving CloudFormation reader is `cleanup-capability.mjs`, which reads the
  // Runtime stack's outputs to resolve the cleanup capability version ARN. Issue
  // #566 adds the Platform stack read so the gate can resolve the
  // `E2eTestControlVersionArn` output and refuse a missing or malformed version
  // before invoking it. The grant is therefore `DescribeStacks` on those two
  // stacks in the application region — not the `AnyWear*` prefix in two regions
  // — and the deleted families are `GetTemplate`/`ListStackResources`,
  // `ListStacks`, `lambda:GetFunction`/`GetFunctionConfiguration`, `ListFunctions`,
  // `sqs:GetQueueAttributes` on `beta-anywear-*`, `ListQueues`,
  // `cloudfront:ListDistributions` and `ssm:GetParametersByPath`. Everything the
  // live gate still reads stays below: the named and stage-contract SSM reads, the
  // ECS/ECR runtime reads, Cognito administration, the wardrobe object read, the
  // api/worker log reads, the auto-tagging dead-letter read, CloudTrail, the
  // `artifact-verify` one-shot and the autoscaling read.
  //
  // This narrowed policy is SOURCE-ONLY until an authorized `deploy-platform`
  // applies it (execution-plan step 7 of #358, not executed by this change). Until
  // then the live `beta-e2e-qualification-role` stays wider than this source, so no
  // least-privilege claim is made here.
  describeStacks(e2e, platformAndRuntime);
  // Issue #566: the E2E gate invokes the currently qualified published version
  // ARN of the Beta provisioning function with SigV4. The grant is the version's
  // exact ARN only: no unqualified function invoke, no `$LATEST` wildcard and no
  // other Lambda action.
  props.testControlVersion.grantInvoke(e2e);
  getParameters(e2e, [...publicParameters, ...admissionNames, 'infra_selection', 'infra_deployment']);
  describeRuntime(e2e);
  // Issue #418: the gate's recovery scene stops the agent task while a live run
  // still owns it, then asserts the recovery scan reclaimed the run with no second
  // effect. `ecs:StopTask` is resource-level, so the statement reuses the cluster
  // task ARN `describeRuntime` above already reads. That ARN is
  // `task/<cluster>/<task-id>` and carries no service segment, so the service is
  // not part of the resource and the existing cluster condition is the bound: it
  // is the same reviewed resource/condition pair the cleanup operation's state
  // machine role already carries (`lib/cleanup-operation.ts`, Runtime stack). This
  // is the qualification principal's one mutating action. No other action is added,
  // nothing starts or registers a task, and the run/describe/one-shot surface above
  // is unchanged — the statement only lets the gate end a task that is already
  // running.
  e2e.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['ecs:StopTask'], resources: [tasks], conditions: clusterCondition,
  }));
  // The stage-contract prefix read on the runtime principal: the Runtime conversion
  // replaced the Base stack-output reads with the contract, so `deploy-runtime`
  // reads the 39 contract names under `/anywear/beta/`. The E2E principal keeps the
  // same prefix read for the gate, through the statement below.
  getStageContractParameters(runtime);
  // The live gate's stage-contract read: the whole `/anywear/beta/` prefix, the
  // same two `GetParameter`/`GetParameters` actions as the named reads above.
  getStageContractParameters(e2e);
  // `delete-egress` reads the stack it destroys; Egress is part of the stage's
  // disposable stack set and the runtime role is the operation's read session.
  // This is a separate runtime-only statement: the deploy/client/data/e2e
  // principals do not read the Egress stack.
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources'],
    resources: [arn('cloudformation', 'stack', 'AnyWearEgressStack-beta/*')],
  }));
  // Issue #415: `deploy-agent` settles the one agent service and the three-signal
  // bake reads the same service under this role, so the runtime principal alone
  // gains `ecs:DescribeServices` on `beta-anywear-agent`. It is deliberately not
  // added to the shared `services` list: `describeRuntime` is also used by the
  // deploy, data and E2E roles, and widening those is out of scope.
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['ecs:DescribeServices'],
    resources: [arn('ecs', 'service', 'beta-anywear/beta-anywear-agent')],
  }));
  // Issue #195: `deploy-runtime` reads the change set back as its AC 4 evidence
  // and executes it. The CDK CLI creates the change set through the bootstrap
  // deploy role; this restricted session only describes, executes or deletes it.
  // The two ARNs are the Runtime stack and its change-set collection; nothing
  // outside the release slice is reachable, and no create action is granted.
  deploy.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudformation:DescribeChangeSet', 'cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet'],
    resources: [arn('cloudformation', 'stack', 'AnyWearRuntimeStack-beta/*'),
      arn('cloudformation', 'changeSet', '*')],
  }));
  // Issue #415: `deploy-agent` drives the agent stack the same way: it reads the
  // agent stack's terminal status and deployed template, then describes, executes
  // or deletes its own change set. The CDK CLI still creates that change set
  // through the bootstrap deploy role, so no create action and no Runtime-stack
  // write is added here; the agent stack is the only new resource in scope.
  deploy.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'],
    resources: [arn('cloudformation', 'stack', 'AnyWearAgentRuntimeStack-beta/*')],
  }));
  deploy.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudformation:DescribeChangeSet', 'cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet'],
    resources: [arn('cloudformation', 'stack', 'AnyWearAgentRuntimeStack-beta/*'),
      arn('cloudformation', 'changeSet', '*')],
  }));
  // Issue #254: `deploy-runtime` repairs the Beta edge after its Runtime stack is
  // terminal by writing one Base-stack parameter, so the deploy role may update
  // that one stack. The resource is the Base stack's ARN form the read grants
  // above already use; the operation's call allow-list pins the
  // previous-template shape, so the template itself cannot change, and no
  // CloudFront or PassRole grant is added.
  deploy.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudformation:UpdateStack'],
    resources: [arn('cloudformation', 'stack', 'AnyWearPlatformStack-beta/*')],
  }));
  // Issue #195: the 300-second six-signal bake runs inside `deploy-runtime` under
  // the read-only runtime session, and its verdict is the step log and the job
  // conclusion (#207). Two read-only statements on the existing read role: the
  // deployed bake alarm states and the worker outbox log lines. No write, no
  // managed policy, no new principal.
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudwatch:DescribeAlarms'],
    resources: [stack.formatArn({
      service: 'cloudwatch', resource: 'alarm', resourceName: 'beta-anywear-*',
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    })],
  }));
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['logs:FilterLogEvents'],
    resources: ['/anywear/beta/worker', '/anywear/beta/worker:*'].map((name) => stack.formatArn({
      service: 'logs', resource: 'log-group', resourceName: name,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    })),
  }));
  deploy.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['ec2:DescribeManagedPrefixLists'], resources: ['*'], conditions: regional,
  }));
  // Issue #165: the authorization preflight explains before the operation mutates
  // whether the restricted sessions can perform their reads. The IAM policy
  // simulator actions have no resource-level scope, so the grant is exactly these
  // two actions on `*`, a read of policy evaluation rather than a mutation.
  for (const principal of [deploy, runtime]) {
    principal.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['iam:SimulatePrincipalPolicy', 'iam:SimulateCustomPolicy'], resources: ['*'],
    }));
  }
  // Runtime synth resolves the existing CloudFront origin header; this is the
  // only runtime secret read required by the deployment consumer itself.
  deploy.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['secretsmanager:GetSecretValue'],
    resources: [`arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:/anywear/beta/cloudfront_origin_header-*`],
  }));
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['ecr:PutImage', 'ecr:GetLifecyclePolicy', 'ecr:StartLifecyclePolicyPreview', 'ecr:GetLifecyclePolicyPreview'],
    resources: [p.repository.repositoryArn],
  }));
  // The four one-shot drivers the runtime session may register and run: the
  // forward migration, the schema-journal probe, the tester allowlist lifecycle and
  // the E2E qualification helper. Each task acts under its own task role, and the run
  // and its platform facts are the evidence; this grant is the invoke surface only.
  oneShots(runtime, ['migrate', 'verify', 'lifecycle', 'artifact-verify'], [
    p.migrationTaskRole.roleArn, p.verificationTaskRole.roleArn, p.lifecycleTaskRole.roleArn, p.oneShotExecutionRole.roleArn,
  ]);
  // Issue #415: the agent's three one-shot families. Each runs in its own
  // `deploy-agent` invocation, registers its definition there and deregisters it
  // before the run ends, so the grant is the invoke surface only: register, run,
  // deregister, pass the three agent task roles plus the one agent execution role,
  // and read the agent families' log streams. The agent repository is read back
  // with the one `ecr:DescribeImages` call `deploy-agent` makes to resolve the
  // release tag to its digest; the three agent task roles pull the image through
  // the agent execution role, never through this session.
  oneShots(runtime, ['agent-bootstrap', 'agent-verify', 'agent-migrate'], [
    p.agentBootstrapTaskRole.roleArn, p.agentVerifyTaskRole.roleArn, p.agentMigrateTaskRole.roleArn,
    p.agentExecutionRole.roleArn,
  ]);
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['ecr:DescribeImages'], resources: [p.agentRepository.repositoryArn],
  }));
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['rds:DescribeDBClusters', 'rds:DescribeEvents', 'cloudwatch:GetMetricStatistics'],
    resources: ['*'], conditions: regional,
  }));
  oneShots(e2e, ['artifact-verify'], [
    p.verificationTaskRole.roleArn, p.oneShotExecutionRole.roleArn,
  ]);
  // The opt-in sizing pre-flight captures each service's autoscaling minimum
  // before any paid workload starts. Application Auto Scaling exposes no
  // resource or tag scope below the account's scalable-target collection, so
  // the Beta region bound is the only narrowing available. Read-only: no
  // scalable-target or scaling-policy mutation is granted here.
  e2e.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['application-autoscaling:DescribeScalableTargets'],
    resources: [arn('application-autoscaling', 'scalable-target', '*')], conditions: regional,
  }));
  const ownedFunctionNames = ['beta-anywear-pre-sign-up', 'beta-anywear-post-confirmation-sync',
    'beta-anywear-e2e-test-control', 'AnyWearPlatformStack-beta-*'];
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['logs:DescribeLogGroups'], resources: ['*'], conditions: regional }));
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['lambda:GetFunction'],
    resources: ownedFunctionNames.map(name => `arn:aws:lambda:${stack.region}:${stack.account}:function:${name}`), conditions: regional }));
  runtime.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['logs:PutRetentionPolicy'],
    resources: ownedFunctionNames.map(name => `arn:aws:logs:${stack.region}:${stack.account}:log-group:/aws/lambda/${name}:*`), conditions: regional }));
  p.userPool.grant(e2e, 'cognito-idp:AdminConfirmSignUp', 'cognito-idp:AdminCreateUser', 'cognito-idp:AdminDeleteUser',
    'cognito-idp:GetUser', 'cognito-idp:AdminSetUserPassword', 'cognito-idp:AdminUpdateUserAttributes',
    'cognito-idp:AdminGetUser', 'cognito-idp:AdminInitiateAuth');
  e2e.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['s3:GetObject'], resources: [p.wardrobeBucket.arnForObjects('*')],
  }));
  e2e.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['logs:FilterLogEvents'], resources: ['api', 'worker'].map((purpose) => stack.formatArn({
      service: 'logs', resource: 'log-group', resourceName: `/anywear/beta/${purpose}:*`,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    })),
  }));
  e2e.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['sqs:ReceiveMessage', 'sqs:ChangeMessageVisibility'], resources: [p.autoTaggingDeadLetterQueue.queueArn],
  }));
  // Issue #217: the E2E `reconcile` operation diffs the Beta pool's
  // `AdminCreateUser` CloudTrail events over the 7-day lookback to find
  // identities no lifecycle manifest names. `cloudtrail:LookupEvents` has no
  // resource-level scope, so the statement is exactly that one read-only action
  // on `*`, bound to the Beta region like the other regional reads above. No
  // other CloudTrail action and no account-wide Cognito listing is added.
  e2e.addToPrincipalPolicy(new iam.PolicyStatement({
    actions: ['cloudtrail:LookupEvents'], resources: ['*'], conditions: regional,
  }));
}
