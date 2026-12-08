import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export interface FoundationStackProps extends cdk.StackProps {}

export class FoundationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);
    if (this.account !== '650880818323' || this.region !== 'ap-east-1') {
      throw new Error('The Foundation stack synthesizes only for account 650880818323 in ap-east-1');
    }

    // Setup GitHub OIDC Trust Provider
    // This is a singleton resource per AWS Account
    const githubProvider = new iam.OpenIdConnectProvider(this, 'GitHubProvider', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    new cdk.CfnOutput(this, 'GitHubOIDCProviderArn', {
      value: githubProvider.openIdConnectProviderArn,
      description: 'The ARN of the GitHub OIDC Provider',
    });

    // GitHub's immutable OIDC subject remains stable if a repository is renamed,
    // so trust only the owner/repository ID form. Issue #266 step 8 moved the
    // owner from `git-malu@11473072` to `anywear-ai@352675702` with every
    // repository ID unchanged and listed both owner subjects for the transfer
    // window; step 24 narrows each trust back to the new owner alone, so the
    // `(owner id, repository id)` pair is trusted exactly once.
    const ownerSubject = (repository: string, id: number, stage: string) =>
      `repo:anywear-ai@352675702/${repository}@${id}:environment:${stage}`;

    // The Dev/Beta/Prod pipeline roles are outside this synthesis, and this stack
    // must never adopt them. Beta was created by the pre-extraction Service CDK
    // (`AnyWear-Service` 426effd, 2026-08-14; the live Beta role was created
    // 2026-10-01) and the `external` migration left it outside the current
    // Foundation instead of importing it. It is still referenced by live IAM state:
    // the Beta role keeps the Platform-owned evidence and pipeline policies. The
    // Dev role is a resource of the older AnyWearInfraStack-dev. Neither trust is
    // currently assumable — the Beta statement is Deny-only for the pre-transfer
    // subjects and the Dev one names the pre-transfer owner — and Production has no
    // pipeline role.
    //
    // Retirement is a separate effective-IAM write, not a synthesis mode: inventory
    // every policy and trust attachment, remove them with an independently
    // authorized IAM writer, and read the effective authorization back after old
    // sessions and consumers cease. Entry point:
    // docs/runbooks/cutover-and-recovery.md#retirement-and-final-qualification.

    const betaSubject = (repository: string, id: number) => ownerSubject(repository, id, 'beta');
    const createRole = (constructId: string, name: string, subject: string) => new iam.Role(this, constructId, {
      roleName: `beta-${name}-role`,
      assumedBy: new iam.WebIdentityPrincipal(githubProvider.openIdConnectProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': subject,
        },
      }),
    });
    const infraSubject = betaSubject('AnyWear-Infra', 1409047265);
    const deploy = createRole('BetaInfraDeployRole', 'infra-deploy', infraSubject);
    const runtime = createRole('BetaInfraRuntimeRole', 'infra-runtime', infraSubject);
    const artifacts = createRole('BetaServiceArtifactRole', 'service-artifact',
      ownerSubject('AnyWear-Service', 1158460323, 'service-artifacts'));
    // Issue #415: the second sealed-artifact producer gets its own publication
    // identity and its own ECR push authorization in Foundation, beside the Service
    // artifact grant and for the same reason: publication must precede a Platform
    // construction that requires sealed inputs, and a second producer must not
    // share the Service role. The trust names the agent publication environment
    // alone, so no other environment of the agent repository can assume it; the
    // grant names only the `anywear-agent` repository Platform creates, so this
    // role cannot push the Service image.
    const agentArtifacts = createRole('BetaAgentArtifactRole', 'agent-artifact',
      ownerSubject('AnyWear-Agent', 1487729267, 'anywear-agent-artifact-publication'));
    agentArtifacts.addToPolicy(new iam.PolicyStatement({
      actions: ['ecr:GetAuthorizationToken'], resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
    }));
    agentArtifacts.addToPolicy(new iam.PolicyStatement({
      actions: ['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage',
        'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage',
        'ecr:DescribeImages', 'ecr:DescribeImageScanFindings', 'ecr:ListImages', 'ecr:GetLifecyclePolicy'],
      resources: [`arn:aws:ecr:${this.region}:${this.account}:repository/anywear-agent`],
    }));
    createRole('BetaServiceDataRole', 'service-data', betaSubject('AnyWear-Service', 1158460323));
    // Issue #344: the Client publication moved into Infra's `publish-client`
    // operation, so the publish role's trust moves with the write: the Client holds
    // no AWS principal after this change and the capability stays confined to this
    // role (it is not added to beta-infra-deploy-role). The role's grants are
    // unchanged; only the trusted environment subject changes.
    createRole('BetaClientPublishRole', 'client-publish', infraSubject);
    createRole('BetaE2EQualificationRole', 'e2e-qualification', betaSubject('AnyWear-E2E', 1317091305));
    // Issue #166 M4: a Base deploy resolves its API origin by reading the
    // Infra-owned Runtime stack (an absent stack is a `ValidationError` that
    // still requires authorization) and, before the MOVE, the legacy Workload
    // stack. Those reads run under this runtime role, whose live read policy is
    // the Base stack's `DedicatedPolicy` and does not yet cover the renamed
    // Runtime stack at M4 (the new Base policy is applied by the same update that
    // needs the pre-read). Foundation therefore owns the read grants and step 8
    // deploys them before M4. The Runtime ARN is permanent. The Workload ARN is
    // transitional: after M3/M4 deletes Workload and the Base literal-origin
    // fallback is the only source, a later reviewed Foundation deploy removes
    // the Workload ARN. Neither grant adds a write, a managed policy or another
    // stack family.
    const stageStackArn = (stackName: string) => this.formatArn({
      service: 'cloudformation', resource: 'stack', resourceName: `${stackName}/*`,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    });
    runtime.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'],
      resources: [stageStackArn('AnyWearRuntimeStack-beta'), stageStackArn('AnyWearWorkloadStack-beta')],
    }));
    // Existing CDK bootstrap roles still own their reviewed deployment policies.
    // Direct callers cannot assume image-publishing or CFN execution roles.
    deploy.addToPolicy(new iam.PolicyStatement({
      actions: ['sts:AssumeRole'],
      resources: [...new Set([this.region, process.env.BILLING_REGION || 'us-east-1'])]
        .flatMap((region) => ['deploy', 'file-publishing', 'lookup'].map((purpose) => (
          `arn:aws:iam::${this.account}:role/cdk-hnb659fds-${purpose}-role-${this.account}-${region}`
        ))),
    }));
    artifacts.addToPolicy(new iam.PolicyStatement({
      actions: ['ecr:GetAuthorizationToken'], resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
    }));
    artifacts.addToPolicy(new iam.PolicyStatement({
      actions: ['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage',
        'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage',
        'ecr:DescribeImages', 'ecr:DescribeImageScanFindings', 'ecr:ListImages', 'ecr:GetLifecyclePolicy'],
      resources: [`arn:aws:ecr:${this.region}:${this.account}:repository/beta-anywear-service`],
    }));

  }
}
