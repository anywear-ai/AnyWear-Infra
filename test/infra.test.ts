import * as cdk from 'aws-cdk-lib';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { Template } from 'aws-cdk-lib/assertions';
import { BillingStack } from '../lib/billing-stack';
import { EgressStack } from '../lib/egress-stack';
import { FoundationStack } from '../lib/foundation-stack';
import { API_DISTRIBUTION_IDENTITY, DEFAULT_QWEATHER_API_HOST, PlatformStack } from '../lib/platform-stack';
import { AgentRuntimeStack } from '../lib/agent-runtime-stack';
import { BASE_EXPORTS } from '../lib/base-exports';
import { stageContractInputs } from '../lib/stage-contract';
import { AGENT_MODEL_DECLARATION, DEPLOYMENT_SQS_DEPTH_ATTRIBUTES, agentModelEnvironment } from '../lib/contracts.mjs';
import runtimePolicies from './fixtures/runtime-policy.json';
import * as path from 'node:path';
import type { ArtifactInputs } from '../lib/artifact-inputs';
const artifactInputs: ArtifactInputs = {
  lambdas: {
    'pre-sign-up': { path: path.resolve(__dirname, 'fixtures/placeholder.zip') },
    'post-confirmation': { path: path.resolve(__dirname, 'fixtures/placeholder.zip') },
    'e2e-test-control': { path: path.resolve(__dirname, 'fixtures/placeholder.zip') },
  },
  runtimePolicy: runtimePolicies,
};
import cdkConfig from '../cdk.json';

// Issue #436 rewind: the deploy operation is plain ESM JavaScript with no
// declaration file, and this test uses exactly one of its proofs — the same one the
// deployment runs against the deployed template. The shape is declared here rather
// than in a new ambient module.
const { assertAgentModelPolicy } = require('../scripts/lib/agent-deploy.mjs') as {
  assertAgentModelPolicy: (template: unknown, expected: Record<string, string>) => {
    grants: number;
    statements: number;
    resource: string;
  };
};

const root = path.resolve(__dirname, '..');

// Issue #166 removed the stopped topology: one Base template per stage. Issue
// #254 moved the Beta API distribution origin from a synthesis argument to the
// `ApiOriginDomainName` stack parameter, so a Beta synthesis needs no origin input.
// Issue #382 removed the identity phase: the Platform stack has one synthesized
// shape, the one the live Base already has.
function synthesizePlatform(stage: string): Record<string, any> {
  const app = new cdk.App();
  const stack = new PlatformStack(app, `AnyWearPlatformStack-${stage}`, { stage, artifactInputs });
  return Template.fromStack(stack).toJSON();
}

function synthesizeFoundation(): Record<string, any> {
  const app = new cdk.App();
  return Template.fromStack(new FoundationStack(app, 'AnyWearFoundationStack', {
    env: { account: '650880818323', region: 'ap-east-1' },
  })).toJSON();
}

function synthesizeBilling(): Record<string, any> {
  const app = new cdk.App();
  return Template.fromStack(new BillingStack(app, 'AnyWearBillingStack-beta', { stage: 'beta' })).toJSON();
}

function hasFunctionNamed(template: Record<string, any>, functionName: string): boolean {
  return Object.values(template.Resources).some((resource: any) => (
    resource.Type === 'AWS::Lambda::Function'
      && resource.Properties?.FunctionName === functionName
  ));
}

function pipelinePolicies(template: Record<string, any>, stage: string): any[] {
  return Object.values(template.Resources).filter((resource: any) => (
    ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type)
      && resource.Properties.Roles?.includes(`${stage}-github-actions-pipeline-role`)
  ));
}

function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function effectivePipelineGrantHash(template: Record<string, any>, stage: string): string {
  // Normalize authorization, not statement packing; preserve intrinsic/condition array order.
  const grants = pipelinePolicies(template, stage).flatMap((policy) => policy.Properties.PolicyDocument.Statement)
    .flatMap((statement: any) => {
      expect(Object.keys(statement).every((key) => ['Action', 'Resource', 'Effect', 'Condition'].includes(key))).toBe(true);
      return [statement.Action].flat().flatMap((Action) => [statement.Resource].flat().map((Resource) => (
        JSON.stringify(canonical({ Action, Resource, Effect: statement.Effect,
          ...(statement.Condition ? { Condition: statement.Condition } : {}) }))
      )));
    });
  return createHash('sha256').update(JSON.stringify([...new Set(grants)].sort())).digest('hex');
}

function policyValueUpperBound(value: any, template: Record<string, any>): any {
  if (Array.isArray(value)) return value.map((entry) => policyValueUpperBound(entry, template));
  if (!value || typeof value !== 'object') return value;
  if (value['Fn::Join']) {
    const [separator, parts] = value['Fn::Join'];
    return policyValueUpperBound(parts, template).join(separator);
  }
  if (value.Ref === 'AWS::StackId') {
    return `arn:aws:cloudformation:ap-east-1:650880818323:stack/${'X'.repeat(128)}/${'X'.repeat(36)}`;
  }
  if (value.Ref) {
    const resource = template.Resources[value.Ref];
    if (resource?.Type === 'AWS::SSM::Parameter') return resource.Properties.Name;
    // Deliberately over-budget the generated CloudFront distribution ID.
    if (resource?.Type === 'AWS::CloudFront::Distribution') return 'X'.repeat(256);
    // A Lambda Version Ref is the qualified function ARN; the version number is
    // at most 10 digits and the function name is bounded to 64 characters.
    if (resource?.Type === 'AWS::Lambda::Version') {
      return `arn:aws:lambda:ap-east-1:650880818323:function:${'X'.repeat(64)}:${'X'.repeat(10)}`;
    }
    throw new Error(`Unbounded policy Ref: ${value.Ref}`);
  }
  if (value['Fn::GetAtt']) {
    const [id, attribute] = value['Fn::GetAtt'];
    expect(attribute).toBe('Arn');
    const resource = template.Resources[id];
    const properties = resource.Properties;
    switch (resource.Type) {
      case 'AWS::S3::Bucket': return `arn:aws:s3:::${properties.BucketName}`;
      case 'AWS::ECR::Repository': return `arn:aws:ecr:ap-east-1:650880818323:repository/${properties.RepositoryName}`;
      case 'AWS::ECS::Cluster': return `arn:aws:ecs:ap-east-1:650880818323:cluster/${properties.ClusterName}`;
      case 'AWS::IAM::Role': return `arn:aws:iam::650880818323:role/${properties.RoleName}`;
      case 'AWS::Lambda::Function': return `arn:aws:lambda:ap-east-1:650880818323:function:${properties.FunctionName}`;
      // A Lambda Version Ref is the qualified function ARN; the version number
      // is at most 10 digits and the function name is bounded to 64 characters.
      case 'AWS::Lambda::Version':
        return `arn:aws:lambda:ap-east-1:650880818323:function:${'X'.repeat(64)}:${'X'.repeat(10)}`;
      case 'AWS::SQS::Queue': return `arn:aws:sqs:ap-east-1:650880818323:${properties.QueueName}`;
      // Cognito UserPoolId has a maximum length of 55.
      case 'AWS::Cognito::UserPool': return `arn:aws:cognito-idp:ap-east-1:650880818323:userpool/${'X'.repeat(55)}`;
      default: throw new Error(`Unbounded policy attribute: ${id}.${attribute}`);
    }
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, policyValueUpperBound(entry, template)]));
}

describe('Platform safety controls', () => {
  it.each([
    ['dev', 'c45a8484eff8aabe92a894d5db6df813457ec863678a55eba153605d00098161'],
    // Includes the Beta-only scoped AdminInitiateAuth grant. #213 removed the
    // admission mode parameter, so the Beta hash was re-recorded from the new
    // source: exactly one SSM admission ARN (the tester allowlist) remains.
    // Issue #566 added `beta-anywear-e2e-test-control` to the Beta Lambda
    // retention inventory (lambda:GetFunction and logs:PutRetentionPolicy).
    ['beta', '8c271399c709866ce58732b9e8d4531dcd823518443955f984e7e04bb1e3e726'],
    ['prod', '12feb7f5939fc6e88051f7b16871a679f6d47f6e5eb73c8fb54b44307d0d528b'],
  ] as const)('preserves pre-quota-repair effective pipeline grants for %s', (stage, baselineHash) => {
    const app = new cdk.App({ context: cdkConfig.context });
    const stack = new PlatformStack(app, `AnyWearPlatformStack-${stage}`, {
      artifactInputs,
      stage, env: { account: '650880818323', region: 'ap-east-1' },
    });
    const template = Template.fromStack(stack).toJSON();
    // Frozen from main 2e03278 before moving the three statements, with deployment CDK flags.
    expect(effectivePipelineGrantHash(template, stage)).toBe(baselineHash);
    const policies = pipelinePolicies(template, stage);
    const inline = policies.filter((policy) => policy.Type === 'AWS::IAM::Policy');
    const managed = policies.filter((policy) => policy.Type === 'AWS::IAM::ManagedPolicy');
    expect(inline).toHaveLength(1);
    expect(managed).toHaveLength(stage === 'beta' ? 1 : 0);
    if (stage === 'beta') {
      const statements = managed[0].Properties.PolicyDocument.Statement;
      expect(managed[0].Properties.Roles).toEqual(['beta-github-actions-pipeline-role']);
      expect(managed[0].Properties.Users).toBeUndefined();
      expect(managed[0].Properties.Groups).toBeUndefined();
      expect(statements).toHaveLength(3);
      expect(statements.map((statement: any) => statement.Action).sort())
        .toEqual(['ecs:ListTagsForResource', 'ecs:TagResource', 'logs:GetLogEvents']);
      expect(inline[0].Properties.PolicyDocument.Statement.every((statement: any) => (
        ![statement.Action].flat().some((action) => statements.some((moved: any) => moved.Action === action))
      ))).toBe(true);
      const inlineBytes = inline.reduce((total, policy) => total
        + Buffer.byteLength(JSON.stringify(policyValueUpperBound(policy.Properties.PolicyDocument, template))), 0);
      // Read-only IAM audit: the externally owned baseline inline policy is 607 bytes.
      expect(inlineBytes + 607).toBeLessThan(10240);
      expect(Buffer.byteLength(JSON.stringify(policyValueUpperBound(managed[0].Properties.PolicyDocument, template))))
        .toBeLessThan(6144);
    }
  });

  it('grants protected lifecycle evidence reads only to the Beta pipeline', () => {
    for (const stage of ['dev', 'beta', 'prod']) {
      const policies = pipelinePolicies(synthesizePlatform(stage), stage);
      const statements = policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement);
      const has = (action: string) => statements.some((statement: any) => [statement.Action].flat().includes(action));
      for (const action of ['logs:GetLogEvents', 'rds:DescribeDBClusters', 'rds:DescribeEvents', 'cloudwatch:GetMetricStatistics', 'ecs:ListTaskDefinitions', 'ecs:DescribeTaskDefinition']) {
        expect(has(action)).toBe(stage === 'beta');
      }
      if (stage === 'beta') {
        const logRead = statements.find((statement: any) => [statement.Action].flat().includes('logs:GetLogEvents'));
        expect(JSON.stringify(logRead.Resource)).toContain('/anywear/beta/one-shot:');
      }
    }
  });

  it('bounds wildcard lifecycle evidence reads to the Beta pipeline region in the single topology', () => {
    const readActions = ['rds:DescribeDBClusters', 'rds:DescribeEvents', 'cloudwatch:GetMetricStatistics', 'ecs:ListTaskDefinitions', 'ecs:DescribeTaskDefinition'];
    {
      const app = new cdk.App();
      const stack = new PlatformStack(app, 'AnyWearPlatformStack-beta', {
        artifactInputs,
        stage: 'beta', env: { account: '650880818323', region: 'ap-east-1' },
      });
      // Issue #382: the dedicated Beta roles are unconditional in the one
      // synthesis path, so this assertion selects the pipeline role's policies
      // explicitly; the runtime role carries its own reviewed reads.
      const policies = Object.values(Template.fromStack(stack).toJSON().Resources)
        .filter((resource: any) => resource.Type === 'AWS::IAM::Policy'
          && resource.Properties.Roles?.includes('beta-github-actions-pipeline-role')) as any[];
      for (const action of readActions) {
        const grants = policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement
          .filter((statement: any) => [statement.Action].flat().includes(action))
          .map((statement: any) => ({ policy, statement })));
        expect(grants).toHaveLength(1);
        expect(grants[0].policy.Properties.Roles).toEqual(['beta-github-actions-pipeline-role']);
        expect([grants[0].statement.Resource].flat()).toEqual(['*']);
        expect(grants[0].statement.Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': 'ap-east-1' } });
      }
    }
  });

  it('covers exact Beta retention inventory without expanding other stages or existing grants', () => {
    const ownedNames = ['beta-anywear-pre-sign-up', 'beta-anywear-post-confirmation-sync',
      'beta-anywear-e2e-test-control', 'AnyWearPlatformStack-beta-*'];
    {
      const app = new cdk.App();
      const stack = new PlatformStack(app, 'AnyWearPlatformStack-beta', {
        artifactInputs,
        stage: 'beta', env: { account: '650880818323', region: 'ap-east-1' },
      });
      const policies = Object.values(Template.fromStack(stack).toJSON().Resources)
        .filter((resource: any) => resource.Type === 'AWS::IAM::Policy'
          && resource.Properties.Roles.includes('beta-github-actions-pipeline-role')) as any[];
      const grants = (action: string) => policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement
        .filter((statement: any) => [statement.Action].flat().includes(action))
        .map((statement: any) => ({ policy, statement })));
      const expectedResources: Record<string, any[]> = {
        'cloudformation:ListStackResources': [{ Ref: 'AWS::StackId' }],
        'lambda:GetFunction': ownedNames.map((name) => `arn:aws:lambda:ap-east-1:650880818323:function:${name}`),
        'logs:DescribeLogGroups': ['*'],
        'logs:PutRetentionPolicy': ownedNames.map((name) => `arn:aws:logs:ap-east-1:650880818323:log-group:/aws/lambda/${name}:*`),
      };
      for (const [action, resources] of Object.entries(expectedResources)) {
        const matches = grants(action);
        expect(matches).toHaveLength(1);
        expect(matches[0].policy.Properties.Roles).toEqual(['beta-github-actions-pipeline-role']);
        expect(matches[0].statement.Effect).toBe('Allow');
        expect([matches[0].statement.Action].flat()).toEqual([action]);
        expect([matches[0].statement.Resource].flat()).toEqual(resources);
        expect(matches[0].statement.Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': 'ap-east-1' } });
      }
      expect(JSON.stringify(grants('cloudformation:ListStackResources')[0].statement.Resource)).not.toContain('*');
      const describe = grants('cloudformation:DescribeStacks');
      expect(describe).toHaveLength(1);
      expect(describe[0].policy.Properties.Roles).toEqual(['beta-github-actions-pipeline-role']);
      expect(describe[0].statement.Action).toEqual(['cloudformation:DescribeStacks', 'ec2:DescribeManagedPrefixLists', 'ecr:DescribeImages']);
      expect(describe[0].statement.Resource).toBe('*');
      expect(describe[0].statement.Condition).toBeUndefined();
      expect(grants('sts:GetCallerIdentity')).toHaveLength(0);
    }
    for (const stage of ['dev', 'prod']) {
      const statements = (Object.values(synthesizePlatform(stage).Resources) as any[])
        .filter((resource) => resource.Type === 'AWS::IAM::Policy'
          && resource.Properties.Roles.includes(`${stage}-github-actions-pipeline-role`))
        .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
      for (const action of ['cloudformation:ListStackResources', 'lambda:GetFunction', 'logs:DescribeLogGroups', 'logs:PutRetentionPolicy']) {
        expect(statements.some((statement: any) => [statement.Action].flat().includes(action))).toBe(false);
      }
      const describe = statements.filter((statement: any) => [statement.Action].flat().includes('cloudformation:DescribeStacks'));
      expect(describe).toHaveLength(1);
      expect(describe[0].Action).toEqual(['cloudformation:DescribeStacks', 'ec2:DescribeManagedPrefixLists', 'ecr:DescribeImages']);
      expect(describe[0].Resource).toBe('*');
      expect(describe[0].Condition).toBeUndefined();
    }
  });

  it('scopes new runtime drill permissions to Beta resources without unsupported ECS IAM constraints', () => {
    const template = synthesizePlatform('beta');
    const statements = pipelinePolicies(template, 'beta')
      .flatMap((resource: any) => resource.Properties.PolicyDocument.Statement);
    const forAction = (action: string) => statements.filter((statement: any) => [statement.Action].flat().includes(action));
    const register = forAction('ecs:RegisterTaskDefinition');
    expect(register).toHaveLength(3);
    expect(register.every((statement: any) => statement.Resource !== '*')).toBe(true);
    expect(JSON.stringify(register)).toContain('beta-anywear-task-audit:*');
    expect(JSON.stringify(register)).toContain('beta-anywear-migrate:*');
    expect(JSON.stringify(register)).toContain('beta-anywear-verify:*');
    expect(register[1].Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': { Ref: 'AWS::Region' } },
      StringLike: { 'aws:RequestTag/anywear-runtime-run-scope': '?*' } });
    expect(forAction('ecs:TagResource')[0].Condition).toEqual({ StringEquals: {
      'aws:RequestedRegion': { Ref: 'AWS::Region' }, 'ecs:CreateAction': 'RegisterTaskDefinition',
    } });
    for (const action of ['ecs:DescribeTaskDefinition', 'ecs:ListTaskDefinitions', 'ecs:DeregisterTaskDefinition',
      'application-autoscaling:DescribeScalableTargets', 'application-autoscaling:DescribeScalingPolicies',
      'application-autoscaling:DescribeScheduledActions']) {
      expect(forAction(action)).toHaveLength(1);
      expect(forAction(action)[0].Resource).toBe('*');
      expect(forAction(action)[0].Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': { Ref: 'AWS::Region' } } });
    }
    const updates = forAction('ecs:UpdateService');
    expect(updates).toHaveLength(2);
    expect(JSON.stringify(updates[0].Resource)).toContain('service/beta-anywear/beta-anywear-api');
    expect(JSON.stringify(updates[1].Resource)).toContain('service/beta-anywear/beta-anywear-worker');
    expect(JSON.stringify(updates[1].Condition.ArnLike)).toContain('beta-anywear-nonpaid-*');
    expect(JSON.stringify(forAction('ecs:StopTask')[0].Resource)).toContain('task/beta-anywear/*');
    expect(forAction('iam:PassRole').every((statement: any) => statement.Condition.StringEquals['iam:PassedToService']
      === 'ecs-tasks.amazonaws.com')).toBe(true);
    const logs = JSON.stringify(forAction('logs:GetLogEvents')[0].Resource);
    for (const purpose of ['task-audit', 'lifecycle', 'tester-cleanup']) {
      expect(logs).toContain(`/anywear/beta/one-shot:log-stream:beta-anywear-${purpose}/OneShot/*`);
    }
    expect(logs).not.toContain('/anywear/beta/one-shot:*');
    expect(JSON.stringify(forAction('logs:FilterLogEvents')[0].Resource)).toContain('/anywear/beta/worker:*');
    expect(forAction('sqs:ReceiveMessage')[0].Resource).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^AsyncRuntimeAutoTaggingDeadLetterQueue/), 'Arn'] });
    expect(forAction('sqs:DeleteMessage')).toHaveLength(0);
    expect(forAction('ssm:PutParameter')).toHaveLength(0);
    expect(forAction('application-autoscaling:RegisterScalableTarget')).toHaveLength(0);
    expect(forAction('sqs:GetQueueAttributes')[0].Resource).toHaveLength(4);
    // #213: the pipeline role reads only the tester allowlist, so CDK collapses the
    // one-element resource list to a single ARN object.
    const pipelineSsmRead = [forAction('ssm:GetParameter')[0].Resource].flat();
    expect(pipelineSsmRead).toHaveLength(1);
    expect(JSON.stringify(pipelineSsmRead)).toContain('TesterAllowlist');
  });

  it('preserves only exact cost families with a separate required request tag and Beta region bound', () => {
    {
      const app = new cdk.App();
      const stack = new PlatformStack(app, 'AnyWearPlatformStack-beta', {
        artifactInputs,
        stage: 'beta', env: { account: '650880818323', region: 'ap-east-1' },
      });
      const statements = pipelinePolicies(Template.fromStack(stack).toJSON(), 'beta')
        .flatMap((resource: any) => resource.Properties.PolicyDocument.Statement);
      const forAction = (action: string) => statements.filter((statement: any) => [statement.Action].flat().includes(action));
      const register = forAction('ecs:RegisterTaskDefinition');
      const arn = (family: string) => stack.resolve(stack.formatArn({
        service: 'ecs', resource: 'task-definition', resourceName: `${family}:*`,
        arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
      }));
      expect(register).toHaveLength(3);
      const normal = register.find((statement: any) => !statement.Condition.StringLike);
      const runtime = register.find((statement: any) => statement.Condition.StringLike?.['aws:RequestTag/anywear-runtime-run-scope']);
      const cost = register.find((statement: any) => statement.Condition.StringLike?.['aws:RequestTag/anywear-lifecycle-evidence-run-scope']);
      expect([normal.Resource].flat()).toEqual(['migrate', 'verify', 'lifecycle', 'tester-cleanup', 'task-audit']
        .map((purpose) => arn(`beta-anywear-${purpose}`)));
      expect([runtime.Resource].flat()).toEqual([arn('beta-anywear-nonpaid-*')]);
      const costFamilies = ['beta-anywear-lifecycle-fixture', ...['migrate', 'verify', 'lifecycle', 'lifecycle-fixture']
        .map((purpose) => `beta-anywear-${purpose}-evidence-*`)];
      expect([cost.Resource].flat()).toEqual(costFamilies.map(arn));
      expect(cost.Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': 'ap-east-1' },
        StringLike: { 'aws:RequestTag/anywear-lifecycle-evidence-run-scope': '?*' } });
      expect(runtime.Condition.StringLike).toEqual({ 'aws:RequestTag/anywear-runtime-run-scope': '?*' });
      for (const statement of register) expect(statement.Condition.StringEquals['aws:RequestedRegion']).toBe('ap-east-1');
      const resources = register.flatMap((statement: any) => [statement.Resource].flat());
      for (const forbidden of ['*', arn('beta-anywear-*'), arn('prod-anywear-migrate'),
        arn('beta-anywear-task-audit-evidence-*'), arn('beta-anywear-tester-cleanup-evidence-*')]) {
        expect(resources).not.toContainEqual(forbidden);
      }
      const tagging = forAction('ecs:TagResource');
      expect(tagging).toHaveLength(1);
      expect(tagging[0].Condition).toEqual({ StringEquals: {
        'aws:RequestedRegion': 'ap-east-1', 'ecs:CreateAction': 'RegisterTaskDefinition',
      } });
      for (const family of costFamilies) expect([tagging[0].Resource].flat()).toContainEqual(arn(family));
      const logs = forAction('logs:GetLogEvents');
      expect(logs).toHaveLength(1);
      expect(logs[0].Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': 'ap-east-1' } });
      for (const family of costFamilies) {
        expect([logs[0].Resource].flat()).toContainEqual(stack.resolve(stack.formatArn({
          service: 'logs', resource: 'log-group', resourceName: `/anywear/beta/one-shot:log-stream:${family}/OneShot/*`,
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
        })));
      }
      expect(JSON.stringify(logs)).not.toContain('/anywear/beta/one-shot:*');
    }
  });

  it('preserves the Production pipeline ECS and PassRole contracts without runtime drill grants', () => {
    const template = synthesizePlatform('prod');
    const statements = Object.values(template.Resources).filter((resource: any) => resource.Type === 'AWS::IAM::Policy'
      && JSON.stringify(resource.Properties.Roles).includes('prod-github-actions-pipeline-role'))
      .flatMap((resource: any) => resource.Properties.PolicyDocument.Statement);
    const ecs = statements.filter((statement: any) => [statement.Action].flat().includes('ecs:RegisterTaskDefinition'));
    expect(ecs).toEqual([{ Action: ['ecs:RegisterTaskDefinition', 'ecs:DeregisterTaskDefinition', 'ecs:RunTask',
      'ecs:DescribeTasks', 'ecs:DescribeServices'], Effect: 'Allow', Resource: '*' }]);
    const pass = statements.find((statement: any) => [statement.Action].flat().includes('iam:PassRole'));
    expect(pass.Resource).toHaveLength(3);
    expect(pass.Condition).toBeUndefined();
    const actions = statements.flatMap((statement: any) => [statement.Action].flat());
    expect(actions).not.toEqual(expect.arrayContaining(['ecs:UpdateService']));
    for (const action of ['ecs:StopTask', 'logs:GetLogEvents', 'logs:FilterLogEvents', 'ecs:TagResource',
      'ecs:ListTaskDefinitions', 'application-autoscaling:DescribeScalableTargets', 'sqs:ReceiveMessage', 'ssm:GetParameter']) {
      expect(actions).not.toContain(action);
    }
  });

  it('keeps custom:e2e_bootstrap in the pool schema but out of the app client read attributes', () => {
    const resources = Object.values(synthesizePlatform('beta').Resources) as any[];
    const userPool = resources.find((resource) => resource.Type === 'AWS::Cognito::UserPool');
    // AWS cannot delete a custom attribute from an existing pool, so the schema
    // keeps it; #213 made it inert by removing the client's read attribute.
    expect(userPool.Properties.Schema).toEqual(expect.arrayContaining([
      expect.objectContaining({ Name: 'e2e_bootstrap', AttributeDataType: 'String', Mutable: false }),
    ]));
    const userPoolClient = resources.find((resource) => resource.Type === 'AWS::Cognito::UserPoolClient');

    expect(userPoolClient.Properties.ReadAttributes).toEqual(expect.arrayContaining([
      'email', 'email_verified',
    ]));
    expect(userPoolClient.Properties.ReadAttributes).not.toContain('custom:e2e_bootstrap');
    expect(userPoolClient.Properties.WriteAttributes).not.toContain('custom:e2e_bootstrap');
  });

  it('gives the PreSignUp trigger a ten-second timeout for its one admission read', () => {
    for (const stage of ['dev', 'beta']) {
      const resources = Object.values(synthesizePlatform(stage).Resources) as any[];
      const preSignUp = resources.find((resource) => resource.Type === 'AWS::Lambda::Function'
        && resource.Properties.FunctionName === `${stage}-anywear-pre-sign-up`);
      expect(preSignUp.Properties.Timeout).toBe(10);
      // The PostConfirmation timeout is unchanged: the trigger's deadline is not a
      // shared Lambda default.
      const sync = resources.find((resource) => resource.Type === 'AWS::Lambda::Function'
        && resource.Properties.FunctionName === `${stage}-anywear-post-confirmation-sync`);
      expect(sync.Properties.Timeout).toBe(30);
    }
  });

  it('enables admin password auth only for the Beta Cognito client', () => {
    for (const stage of ['dev', 'beta', 'prod']) {
      const resources = Object.values(synthesizePlatform(stage).Resources) as any[];
      const userPoolClient = resources.find((resource) => resource.Type === 'AWS::Cognito::UserPoolClient');
      const flows = userPoolClient.Properties.ExplicitAuthFlows;
      if (stage === 'beta') expect(flows).toEqual(expect.arrayContaining(['ALLOW_ADMIN_USER_PASSWORD_AUTH', 'ALLOW_USER_SRP_AUTH']));
      else expect(flows).not.toContain('ALLOW_ADMIN_USER_PASSWORD_AUTH');
    }
  });

  it('uses the worker visibility and duplicate-delivery budget on both task queues', () => {
    const resources = Object.values(synthesizePlatform('beta').Resources) as any[];
    for (const [taskType, policy] of Object.entries(runtimePolicies)) {
      const queue = resources.find((resource) => resource.Type === 'AWS::SQS::Queue'
        && resource.Properties.QueueName === `beta-anywear-${taskType}`);
      expect(queue.Properties.VisibilityTimeout).toBe(policy.queueVisibilitySeconds);
      expect(queue.Properties.RedrivePolicy.maxReceiveCount).toBe(policy.maxReceives);
      expect(queue.Properties.RedrivePolicy.maxReceiveCount).toBeGreaterThan(policy.maxAttempts);
    }
  });

  it('keeps dev compute local while provisioning managed dependencies', () => {
    const resources = Object.values(synthesizePlatform('dev').Resources) as any[];

    expect(resources.filter((resource) => resource.Type === 'AWS::RDS::DBCluster')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::SQS::Queue')).toHaveLength(6);
    expect(resources.filter((resource) => resource.Type === 'AWS::ECR::Repository')).toHaveLength(1);
    expect(resources.filter((resource) => resource.Type === 'AWS::ECS::Cluster')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::ECS::Service')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::ElasticLoadBalancingV2::LoadBalancer')).toHaveLength(0);
  });

  it('keeps long-lived state and the shared ECS boundary in PlatformStack', () => {
    const template = synthesizePlatform('beta');
    const resources = Object.values(template.Resources) as any[];

    expect(resources.filter((resource) => resource.Type === 'AWS::RDS::DBCluster')).toHaveLength(1);
    // Issue #415: the second sealed-artifact identity gets its own repository, so
    // the Platform stack keeps two and neither is an ECS resource.
    const repositories = resources.filter((resource) => resource.Type === 'AWS::ECR::Repository');
    expect(repositories).toHaveLength(2);
    const agentRepository = repositories.find((resource) => resource.Properties.RepositoryName === 'anywear-agent');
    expect(agentRepository).toBeDefined();
    expect(agentRepository.DeletionPolicy).toBe('Retain');
    expect(agentRepository.Properties.ImageTagMutability).toBe('IMMUTABLE');
    expect(agentRepository.Properties.ImageScanningConfiguration).toEqual({ ScanOnPush: true });
    expect(resources.filter((resource) => resource.Type === 'AWS::SQS::Queue')).toHaveLength(6);
    expect(resources.filter((resource) => resource.Type === 'AWS::ECS::Cluster')).toHaveLength(1);
    expect(resources.filter((resource) => resource.Type === 'AWS::ECS::Service')).toHaveLength(0);
    // AC35③/AC36: the agent's task definitions and service live only in the agent
    // stack; the persistent stack never synthesizes one.
    expect(resources.filter((resource) => resource.Type === 'AWS::ECS::TaskDefinition')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::ElasticLoadBalancingV2::LoadBalancer')).toHaveLength(0);
    const parameters = resources.filter((resource) => resource.Type === 'AWS::SSM::Parameter');
    expect(parameters.some((parameter: any) => parameter.Properties.Name.endsWith('/qweather_api_key'))).toBe(false);
    const roleNames = resources
      .filter((resource) => resource.Type === 'AWS::IAM::Role')
      .map((resource) => resource.Properties?.RoleName);
    expect(roleNames).toContain('beta-anywear-migration-task');
    expect(roleNames).toContain('beta-anywear-verification-task');
  });

  it('seeds the agent secret with the writer endpoint and no credentials', () => {
    // Issue #415: `agent-bootstrap`'s only database inputs are two ARNs and no task
    // definition may carry a DSN, so the Aurora writer endpoint has to be in the
    // secret Platform creates. The initial value is exactly those four members;
    // bootstrap generates the credentials and rewrites the secret.
    const template = synthesizePlatform('beta');
    const secretId = Object.entries(template.Resources as any).find(([, resource]: [string, any]) => (
      resource.Type === 'AWS::SecretsManager::Secret'
      && resource.Properties?.Name === '/anywear/beta/agent_database'))?.[0];
    expect(secretId).toBeDefined();
    const secret = (template.Resources as any)[secretId!];
    expect(secret.DeletionPolicy).toBe('Retain');
    expect(secret.Properties.GenerateSecretString).toBeUndefined();
    const expression = JSON.stringify(secret.Properties.SecretString).replaceAll('\\"', '"');
    for (const member of ['"host"', '"port"', '"dbname":"anywear_agent"', '"engine":"postgres"']) {
      expect(expression).toContain(member);
    }
    expect(expression).not.toMatch(/username|password/);
    // The endpoint is the Aurora writer endpoint, not a literal.
    expect(expression).toContain('Endpoint.Address');
    expect(expression).toContain('Endpoint.Port');
  });

  it('publishes the image-derivatives queue URL on every stage and its DLQ URL on Beta', () => {
    for (const stage of ['dev', 'beta', 'prod']) {
      const template = synthesizePlatform(stage);
      expect(template.Outputs.ImageDerivativesQueueUrl).toBeDefined();
      expect(template.Outputs.ImageDerivativesQueueUrl.Value)
        .toEqual({ Ref: expect.stringMatching(/^AsyncRuntimeImageDerivativesQueue[A-F0-9]{8}$/) });
      // The dead-letter URLs stay Beta-only, exactly like the two older families.
      expect(template.Outputs.ImageDerivativesDlqUrl === undefined).toBe(stage !== 'beta');
    }
  });

  it('uses the dedicated QWeather API host for every stage by default', () => {
    for (const stage of ['dev', 'beta', 'prod']) {
      const resources = Object.values(synthesizePlatform(stage).Resources) as any[];
      const parameter = resources.find((resource) => (
        resource.Type === 'AWS::SSM::Parameter'
        && resource.Properties?.Name === `/anywear/${stage}/qweather_api_host`
      ));

      expect(parameter?.Properties?.Value).toBe(DEFAULT_QWEATHER_API_HOST);
    }
  });


  it('allows the Beta database to pause at zero ACU after five minutes without connections', () => {
    const resources = Object.values(synthesizePlatform('beta').Resources) as any[];
    const database = resources.find((resource) => resource.Type === 'AWS::RDS::DBCluster');
    const instances = resources.filter((resource) => resource.Type === 'AWS::RDS::DBInstance');

    expect(database.Properties.Engine).toBe('aurora-postgresql');
    expect(database.Properties.EngineVersion).toBe('17.7');
    expect(database.Properties.ServerlessV2ScalingConfiguration).toEqual({
      MinCapacity: 0,
      MaxCapacity: 2,
      SecondsUntilAutoPause: 300,
    });
    expect(instances).toHaveLength(1);
    expect(instances[0].Properties.DBInstanceClass).toBe('db.serverless');
    expect(database.Properties.DeletionProtection).toBe(true);
    expect(database.Properties.BackupRetentionPeriod).toBe(7);
    expect(database.Properties.PreferredBackupWindow).toBe('16:00-16:30');
    expect(database.Properties.PreferredBackupWindow).toMatch(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/);
    // Issue #166: Beta's data is persistent Base state; a Base update can never
    // replace or delete the cluster.
    expect(database.DeletionPolicy).toBe('Retain');
    expect(database.UpdateReplacePolicy).toBe('Retain');
  });

  it('keeps Beta egress and compute out of the persistent Base stack', () => {
    const template = synthesizePlatform('beta');
    const resources = Object.values(template.Resources) as any[];
    // The disposable Egress stack owns the NAT, the EIP and the S3 gateway
    // endpoint; deleting it leaves the Base subnets isolated.
    expect(resources.filter((resource) => resource.Type === 'AWS::EC2::NatGateway')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::EC2::EIP')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::EC2::VPCEndpoint')).toHaveLength(0);
    expect(resources.filter((resource) => resource.Type === 'AWS::EC2::Subnet')).toHaveLength(6);
    // The public route tables carry only the internet-gateway default route; no
    // Base route table has a NAT route or an S3 prefix-list route.
    const routes = resources.filter((resource) => resource.Type === 'AWS::EC2::Route');
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.every((route) => route.Properties.NatGatewayId === undefined
      && route.Properties.GatewayId !== undefined)).toBe(true);
    // Base owns each subnet's route table and its single association; the
    // disposable Egress stack only adds default routes into these tables.
    const routeTables = resources.filter((resource) => resource.Type === 'AWS::EC2::RouteTable');
    const associations = resources.filter((resource) => resource.Type === 'AWS::EC2::SubnetRouteTableAssociation');
    expect(routeTables).toHaveLength(6);
    expect(associations).toHaveLength(6);
    // The Egress boundary is a same-account CloudFormation export/import pair:
    // Base exports its VPC, the NAT placement subnet and the two Private route
    // tables; Egress imports them and creates no association of its own.
    const exported = Object.fromEntries(Object.values(template.Outputs)
      .filter((output: any) => output.Export?.Name)
      .map((output: any) => [output.Export.Name, output.Value]));
    expect(Object.keys(exported).sort()).toEqual([BASE_EXPORTS.vpcId, BASE_EXPORTS.natSubnetId,
      ...BASE_EXPORTS.privateRouteTableIds].sort());
    expect(exported[BASE_EXPORTS.vpcId]).toEqual({ Ref: expect.stringMatching(/^AnyWearVpc[A-F0-9]{8}$/) });
    expect(exported[BASE_EXPORTS.natSubnetId]).toEqual({ Ref: expect.stringMatching(/^AnyWearVpcPublicSubnet1Subnet[A-F0-9]{8}$/) });
    for (const [index, exportName] of BASE_EXPORTS.privateRouteTableIds.entries()) {
      expect(exported[exportName]).toEqual({ Ref: expect.stringMatching(
        new RegExp(`^${['AnyWearVpcPrivateSubnet1RouteTable', 'AnyWearVpcPrivateSubnet2RouteTable'][index]}[A-F0-9]{8}$`)) });
    }
    expect(resources.filter((resource) => resource.Type === 'AWS::RDS::DBCluster')).toHaveLength(1);
    expect(resources.filter((resource) => resource.Type === 'AWS::ECS::Cluster')).toHaveLength(1);
    // No environment activity output exists any more: run state is the existence
    // of the Runtime stack.
    expect(template.Outputs.BetaActive).toBeUndefined();
    expect(JSON.stringify(template.Outputs)).not.toContain('BetaActive');

    // The API distribution is pinned to the live source logical ID, uses the
    // literal origin, and is retained.
    const distributions = Object.entries(template.Resources)
      .filter(([, resource]: [string, any]) => resource.Type === 'AWS::CloudFront::Distribution');
    expect(distributions).toHaveLength(2);
    expect(distributions.map(([id]) => id)).toContain(API_DISTRIBUTION_IDENTITY.logicalId);
    expect(distributions.map(([id]) => id)).toContainEqual(expect.stringMatching(/^AnyWearClientDistribution[A-F0-9]{8}$/));
    const [, apiDistribution] = distributions.find(([id]) => id === API_DISTRIBUTION_IDENTITY.logicalId)! as [string, any];
    // Issue #254: the origin is the `ApiOriginDomainName` stack parameter, so the
    // template carries no load-balancer literal and a Runtime deploy can repoint
    // the edge by writing that one parameter. The parameter keeps the DNS-name
    // guard the deleted synthesis context used and has no default, so a Base
    // deploy must supply the value.
    expect(apiDistribution.Properties.DistributionConfig.Origins[0]).toMatchObject({
      Id: API_DISTRIBUTION_IDENTITY.originId,
      DomainName: { Ref: 'ApiOriginDomainName' },
    });
    expect(template.Parameters.ApiOriginDomainName).toMatchObject({
      Type: 'String',
      AllowedPattern: '^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$',
    });
    expect(template.Parameters.ApiOriginDomainName.Default).toBeUndefined();
    expect(template.Parameters.ApiOriginDomainName.Description).toMatch(/API load-balancer DNS name/);
    expect(apiDistribution.Properties.DistributionConfig.DefaultCacheBehavior.TargetOriginId)
      .toBe(API_DISTRIBUTION_IDENTITY.originId);
    expect(apiDistribution.DeletionPolicy).toBe('Retain');
    expect(apiDistribution.UpdateReplacePolicy).toBe('Retain');

    // Persistent Base resources are retained together.
    for (const resource of resources.filter((entry) => entry.Type === 'AWS::S3::Bucket')) {
      expect(resource.UpdateReplacePolicy).toBe('Retain');
      expect(resource.DeletionPolicy).toBe('Retain');
    }
    const userPool = resources.find((resource) => resource.Type === 'AWS::Cognito::UserPool');
    expect(userPool.UpdateReplacePolicy).toBe('Retain');
    const repository = resources.find((resource) => resource.Type === 'AWS::ECR::Repository'
      && resource.Properties.RepositoryName === 'beta-anywear-service');
    expect(repository.UpdateReplacePolicy).toBe('Retain');
    expect(repository.DeletionPolicy).toBe('Retain');
  });


  it('keeps billing controls out of regional platform stacks', () => {
    const betaResources = Object.values(synthesizePlatform('beta').Resources) as any[];
    const prodResources = Object.values(synthesizePlatform('prod').Resources) as any[];

    expect(betaResources.some((resource) => resource.Type === 'AWS::EC2::VPCEndpoint')).toBe(false);
    expect(betaResources.some((resource) => resource.Type === 'AWS::Budgets::Budget')).toBe(false);
    expect(betaResources.some((resource) => resource.Type === 'AWS::CE::AnomalyMonitor')).toBe(false);
    expect(prodResources.some((resource) => resource.Type === 'AWS::Budgets::Budget')).toBe(false);
  });

  it('configures the approved Beta budget and anomaly notifications in the billing stack', () => {
    const resources = Object.values(synthesizeBilling().Resources) as any[];
    const budget = resources.find((resource) => resource.Type === 'AWS::Budgets::Budget');
    const anomalyMonitor = resources.find((resource) => resource.Type === 'AWS::CE::AnomalyMonitor');
    const anomalySubscription = resources.find((resource) => resource.Type === 'AWS::CE::AnomalySubscription');
    const subscriptions = resources.filter((resource) => resource.Type === 'AWS::SNS::Subscription');

    expect(budget.Properties.Budget.BudgetLimit).toEqual({ Amount: 300, Unit: 'USD' });
    expect(budget.Properties.NotificationsWithSubscribers).toHaveLength(4);
    expect(budget.Properties.NotificationsWithSubscribers.map((entry: any) => entry.Notification.NotificationType))
      .toEqual(['ACTUAL', 'ACTUAL', 'ACTUAL', 'FORECASTED']);
    expect(anomalyMonitor.Properties.MonitorType).toBe('DIMENSIONAL');
    expect(anomalyMonitor.Properties.MonitorDimension).toBe('SERVICE');
    expect(anomalySubscription.Properties.Threshold).toBe(10);
    expect(anomalySubscription.Properties.Frequency).toBe('IMMEDIATE');
    expect(anomalySubscription.Properties.Subscribers).toHaveLength(1);
    expect(anomalySubscription.Properties.Subscribers[0].Type).toBe('SNS');
    expect(anomalySubscription.Properties.Subscribers[0].Address.Ref).toBeDefined();
    expect(subscriptions).toHaveLength(2);
    expect(subscriptions.map((resource: any) => resource.Properties.Endpoint).sort()).toEqual([
      'luma26c@gmail.com',
      'windy005@126.com',
    ]);
  });

  it('configures only the approved recipients on Beta operations', () => {
    const resources = Object.values(synthesizePlatform('beta').Resources) as any[];
    const subscriptions = resources.filter((resource) => resource.Type === 'AWS::SNS::Subscription');

    expect(subscriptions.map((resource: any) => resource.Properties.Endpoint).sort()).toEqual([
      'luma26c@gmail.com',
      'windy005@126.com',
    ]);
  });

  it('expires unpromoted task attempts after seven days', () => {
    const template = synthesizePlatform('beta');
    const bucket = Object.values(template.Resources).find(
      (resource: any) => resource.Type === 'AWS::S3::Bucket',
    ) as any;
    expect(bucket.Properties.LifecycleConfiguration.Rules).toContainEqual(expect.objectContaining({
      Id: 'ExpireUnpromotedTaskAttempts',
      Prefix: 'task-attempts/',
      ExpirationInDays: 7,
    }));
  });

  // Issue #321: an abandoned object-deletion manifest is archived to
  // `object-deletion-archive/<yyyy>/<mm>/<manifest_id>.json` before its row is
  // deleted, so the keys outlive the record by a stated year. The rule is on the
  // wardrobe bucket in every stage (the bucket exists in every stage), and the
  // seven-day task-attempt rule is retained beside it.
  it('expires the object-deletion archive after a year on every stage', () => {
    for (const stage of ['dev', 'beta', 'prod']) {
      const template = synthesizePlatform(stage);
      const bucket = Object.values(template.Resources).find((resource: any) => resource.Type === 'AWS::S3::Bucket'
        && JSON.stringify(resource.Properties.BucketName ?? '').includes('anywear-wardrobe-bucket')) as any;
      expect(bucket).toBeDefined();
      expect(bucket.Properties.LifecycleConfiguration.Rules).toContainEqual(expect.objectContaining({
        Id: 'ExpireObjectDeletionArchive',
        Prefix: 'object-deletion-archive/',
        ExpirationInDays: 365,
      }));
      expect(bucket.Properties.LifecycleConfiguration.Rules).toContainEqual(expect.objectContaining({
        Id: 'ExpireUnpromotedTaskAttempts', Prefix: 'task-attempts/', ExpirationInDays: 7,
      }));
      // The archive prefix is the whole rule: no other prefix, tag filter or
      // transition is added to either rule.
      expect(bucket.Properties.LifecycleConfiguration.Rules).toHaveLength(2);
    }
  });

  it('creates the test-user trigger only outside production', () => {
    const devTemplate = synthesizePlatform('dev');
    const prodTemplate = synthesizePlatform('prod');
    expect(hasFunctionNamed(devTemplate, 'dev-anywear-pre-sign-up')).toBe(true);
    expect(hasFunctionNamed(prodTemplate, 'prod-anywear-pre-sign-up')).toBe(false);
  });

  it('retains every Beta Lambda log group for two weeks without changing Production', () => {
    const beta = synthesizePlatform('beta');
    const betaResources = Object.entries(beta.Resources) as [string, any][];
    const betaFunctions = betaResources.filter(([, resource]) => resource.Type === 'AWS::Lambda::Function');
    const betaApplicationFunctions = betaFunctions.filter(([, resource]) => resource.Properties?.FunctionName);
    const betaLambdaLogGroups = betaApplicationFunctions.map(([functionId]) => {
      const logGroup = betaResources.find(([, resource]) => resource.Type === 'AWS::Logs::LogGroup'
        && JSON.stringify(resource.Properties?.LogGroupName).includes(`"Ref":"${functionId}"`));
      expect(logGroup).toBeDefined();
      return logGroup![1];
    });

    // Issue #566 adds the Beta-only provisioning function to the two Cognito
    // triggers; every Beta application function keeps the same 14-day retention.
    expect(betaApplicationFunctions).toHaveLength(3);
    expect(betaLambdaLogGroups).toHaveLength(betaApplicationFunctions.length);
    expect(betaLambdaLogGroups.every((logGroup) => logGroup.Properties.RetentionInDays === 14)).toBe(true);

    const betaRetentionResources = betaResources.filter(([, resource]) => resource.Type === 'Custom::LogRetention'
      && JSON.stringify(resource.Properties.LogGroupName).includes('CustomResourceProviderHandler'));
    const betaCustomProviderHandlers = betaFunctions.filter(([functionId]) => functionId.includes('CustomResourceProviderHandler'));
    expect(betaRetentionResources).toHaveLength(betaCustomProviderHandlers.length);
    expect(betaRetentionResources.every(([, resource]) => resource.Properties.RetentionInDays === 14)).toBe(true);
    expect(betaRetentionResources.every(([, resource]) => JSON.stringify(resource.Properties.LogGroupName).includes('CustomResourceProviderHandler'))).toBe(true);
    expect(betaResources.some(([, resource]) => resource.Type === 'AWS::Logs::LogGroup'
      && JSON.stringify(resource.Properties?.LogGroupName).includes('CustomResourceProvider'))).toBe(false);

    const prod = synthesizePlatform('prod');
    const prodResources = Object.entries(prod.Resources) as [string, any][];
    const prodFunctions = prodResources.filter(([, resource]) => resource.Type === 'AWS::Lambda::Function');
    const prodApplicationFunctions = prodFunctions.filter(([, resource]) => resource.Properties?.FunctionName);
    for (const [functionId] of prodApplicationFunctions) {
      const logGroup = prodResources.find(([, resource]) => resource.Type === 'AWS::Logs::LogGroup'
        && JSON.stringify(resource.Properties?.LogGroupName).includes(`"Ref":"${functionId}"`));
      if (logGroup) {
        expect(logGroup[1].Properties.RetentionInDays).toBe(731);
      }
    }

    expect(prodApplicationFunctions).toHaveLength(1);
    expect(prodResources.some(([, resource]) => resource.Type === 'AWS::Logs::LogGroup'
      && resource.Properties?.RetentionInDays === 14)).toBe(false);
  });

  it('retains the Beta Container Insights performance log group for two weeks', () => {
    const betaResources = Object.values(synthesizePlatform('beta').Resources) as any[];
    const betaContainerInsightsRetentionResources = betaResources.filter((resource) => (
      resource.Type === 'Custom::LogRetention'
        && resource.Properties?.LogGroupName === '/aws/ecs/containerinsights/beta-anywear/performance'
    ));

    expect(betaContainerInsightsRetentionResources).toHaveLength(1);
    expect(betaContainerInsightsRetentionResources[0].Properties.RetentionInDays).toBe(14);

    const prodResources = Object.values(synthesizePlatform('prod').Resources) as any[];
    expect(prodResources.some((resource) => (
      resource.Type === 'Custom::LogRetention'
        && resource.Properties?.LogGroupName === '/aws/ecs/containerinsights/prod-anywear/performance'
    ))).toBe(false);
  });

  it('creates the one Beta admission parameter with the empty default only in Beta', () => {
    const beta = synthesizePlatform('beta');
    const betaParameterNames = Object.values(beta.Resources)
      .filter((resource: any) => resource.Type === 'AWS::SSM::Parameter')
      .map((resource: any) => resource.Properties.Name as string);
    // #213: `/anywear/beta/tester_allowlist` is the only admission parameter. The
    // retired mode name is composed here so this test does not spell it out.
    const retiredModeName = ['admission', 'mode'].join('_');
    expect(betaParameterNames.some((name) => name.includes(retiredModeName))).toBe(false);
    const betaAdmissionParameters = Object.values(beta.Resources).filter(
      (resource: any) => resource.Type === 'AWS::SSM::Parameter'
        && resource.Properties.Name === '/anywear/beta/tester_allowlist',
    ) as any[];
    expect(betaAdmissionParameters.map((parameter) => parameter.Properties)).toEqual([
      expect.objectContaining({ Name: '/anywear/beta/tester_allowlist', Type: 'String', Value: '[]' }),
    ]);
    expect(betaParameterNames.filter((name) => name === '/anywear/beta/tester_allowlist')).toHaveLength(1);
    const betaPolicies = Object.values(beta.Resources).filter((resource: any) => resource.Type === 'AWS::IAM::Policy');
    const verificationGrant = betaPolicies.flatMap((policy: any) => policy.Properties.PolicyDocument.Statement)
      .find((statement: any) => JSON.stringify(statement.Action).includes('cognito-idp:AdminUpdateUserAttributes'));
    expect(verificationGrant).toBeDefined();
    expect(verificationGrant.Action).toEqual(expect.arrayContaining([
      'cognito-idp:AdminUpdateUserAttributes', 'cognito-idp:AdminGetUser',
    ]));
    expect(JSON.stringify(verificationGrant.Resource)).toContain('AnyWearUserPool');
    expect(JSON.stringify(verificationGrant.Resource)).not.toContain('*');
    const adminAuthGrant = betaPolicies.flatMap((policy: any) => policy.Properties.PolicyDocument.Statement)
      .find((statement: any) => [statement.Action].flat().includes('cognito-idp:AdminInitiateAuth'));
    expect(adminAuthGrant).toBeDefined();
    expect([adminAuthGrant.Action].flat()).toContain('cognito-idp:AdminInitiateAuth');
    expect(JSON.stringify(adminAuthGrant.Resource)).toContain('AnyWearUserPool');
    expect(JSON.stringify(adminAuthGrant.Resource)).not.toContain('*');
    for (const stage of ['dev', 'prod']) {
      const template = synthesizePlatform(stage);
      expect(Object.values(template.Resources).some((resource: any) => resource.Type === 'AWS::SSM::Parameter'
        && /\/tester_allowlist$/.test(resource.Properties.Name))).toBe(false);
      expect(JSON.stringify(template)).not.toContain('cognito-idp:AdminUpdateUserAttributes');
      expect(JSON.stringify(template)).not.toContain('cognito-idp:AdminGetUser');
      expect(JSON.stringify(template)).not.toContain('cognito-idp:AdminInitiateAuth');
    }
  });

  it('gives the PreSignUp trigger and the lifecycle task the tester allowlist only', () => {
    const template = synthesizePlatform('beta');
    const resources = Object.values(template.Resources) as any[];
    const expectedParameterId = Object.entries(template.Resources).find(
      ([, resource]: [string, any]) => resource.Type === 'AWS::SSM::Parameter'
        && resource.Properties.Name === '/anywear/beta/tester_allowlist',
    )![0];
    const ssmStatements = (resource: any) => {
      const roleId = resource.Properties.Role['Fn::GetAtt'][0];
      const policies = resources.filter((candidate) => candidate.Type === 'AWS::IAM::Policy'
        && candidate.Properties.Roles.some((role: any) => role.Ref === roleId));
      return policies.flatMap((policy: any) => policy.Properties.PolicyDocument.Statement)
        .filter((statement: any) => JSON.stringify(statement.Action).includes('ssm:'));
    };
    for (const functionName of ['beta-anywear-pre-sign-up', 'beta-anywear-post-confirmation-sync']) {
      const trigger = resources.find((resource) => resource.Type === 'AWS::Lambda::Function'
        && resource.Properties.FunctionName === functionName);
      // The trigger-level activity variable is gone: the admission decision gates
      // the same paths, and the stopped state is carried by the stack outputs.
      expect(trigger.Properties.Environment?.Variables?.BETA_ACTIVE).toBeUndefined();
      expect(JSON.stringify(trigger.Properties.Environment ?? {})).not.toContain('BETA_ACTIVE');
      const statements = ssmStatements(trigger);
      if (functionName === 'beta-anywear-pre-sign-up') {
        // Registration is the one admission decision, so only this trigger reads
        // the list.
        expect(statements).toHaveLength(1);
        expect(statements[0].Action).toEqual(['ssm:GetParameter', 'ssm:GetParameters']);
        // A one-element resource list is a single ARN object in the template.
        const resources = [statements[0].Resource].flat();
        expect(resources).toHaveLength(1);
        expect(resources.map((resource: any) => resource['Fn::Join'][1].at(-1).Ref))
          .toEqual([expectedParameterId]);
        expect(JSON.stringify(resources)).not.toContain('*');
      } else {
        // PostConfirmation provisions without reading admission: no SSM grant.
        expect(statements).toHaveLength(0);
      }
    }
    const lifecycleRoleId = Object.entries(template.Resources).find(([, resource]: [string, any]) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === 'beta-anywear-lifecycle-task'
    ))![0];
    const lifecycleStatements = resources.filter((resource) => resource.Type === 'AWS::IAM::Policy'
      && resource.Properties.Roles.some((role: any) => role.Ref === lifecycleRoleId))
      .flatMap((policy: any) => policy.Properties.PolicyDocument.Statement)
      .filter((statement: any) => JSON.stringify(statement.Action).includes('ssm:'));
    expect(lifecycleStatements).toHaveLength(1);
    expect(lifecycleStatements[0].Action).toEqual(['ssm:GetParameter', 'ssm:GetParameters', 'ssm:PutParameter']);
    const lifecycleResources = [lifecycleStatements[0].Resource].flat();
    expect(lifecycleResources).toHaveLength(1);
    expect(lifecycleResources.map((resource: any) => resource['Fn::Join'][1].at(-1).Ref))
      .toEqual([expectedParameterId]);
    expect(JSON.stringify(lifecycleResources)).not.toContain('*');
  });

  it('publishes exactly the 41 Beta stage-contract parameters without duplicates', () => {
    const resources = Object.values(synthesizePlatform('beta').Resources) as any[];
    const parameters = resources.filter((resource) => resource.Type === 'AWS::SSM::Parameter');
    const names = parameters.map((parameter) => parameter.Properties.Name);
    expect(new Set(names).size).toBe(names.length);
    // #213 removed the admission mode parameter, #382 made the cleanup role ARN
    // unconditional, and #415 added the five agent identity names: 42 -> 47
    // published parameters.
    expect(parameters).toHaveLength(47);
    const stageContract = parameters.filter((parameter) => (
      parameter.Properties.Description?.startsWith('AnyWear-Infra AnyWearRuntimeStack-beta stage contract: ')));
    expect(stageContract).toHaveLength(41);
    expect(stageContract.map((parameter) => parameter.Properties.Name).sort()).toEqual([
      'agent_database_secret_arn', 'agent_repository_arn', 'agent_repository_name', 'agent_repository_uri',
      'agent_security_group_id',
      'api_base_url', 'api_security_group_id', 'auto_tagging_dlq_name', 'auto_tagging_dlq_url', 'auto_tagging_queue_arn',
      'auto_tagging_queue_name', 'auto_tagging_queue_url', 'cleanup_task_role_arn', 'cloudfront_prefix_list_id',
      'database_host', 'database_port', 'database_secret_arn', 'ecs_cluster_arn', 'ecs_cluster_name',
      'isolated_subnet_ids', 'load_balancer_security_group_id', 'one_shot_execution_role_arn',
      'one_shot_log_group_arn', 'one_shot_log_group_name', 'one_shot_security_group_id', 'operations_topic_arn',
      'private_subnet_ids', 'public_subnet_ids', 's3_bucket_arn', 'service_repository_arn',
      'service_repository_name', 'service_repository_uri', 'verification_task_role_arn', 'vlm_config_arn', 'vpc_id',
      'vto_dlq_name', 'vto_dlq_url', 'vto_queue_arn', 'vto_queue_name', 'vto_queue_url', 'worker_security_group_id',
    ].map((name) => `/anywear/beta/${name}`).sort());
    expect(stageContract.filter((parameter) => parameter.Properties.Type === 'StringList')
      .map((parameter) => parameter.Properties.Name).sort())
      .toEqual(['/anywear/beta/isolated_subnet_ids', '/anywear/beta/private_subnet_ids', '/anywear/beta/public_subnet_ids']);
    expect(stageContract.every((parameter) => ['String', 'StringList'].includes(parameter.Properties.Type))).toBe(true);
    expect(stageContract.every((parameter) => parameter.Properties.Name.startsWith('/anywear/beta/'))).toBe(true);
    expect(stageContract.every((parameter) => parameter.Properties.Description.length > 60)).toBe(true);
    expect(stageContract.find((parameter) => parameter.Properties.Name === '/anywear/beta/vlm_config_arn')!.Properties.Value)
      .toBe('arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/doubao_vlm_config-FEH2DQ');
    expect(stageContract.find((parameter) => parameter.Properties.Name === '/anywear/beta/cloudfront_prefix_list_id')!
      .Properties.Value).toBe('pl-14b2577d');
    // The cleanup role and its ARN parameter are unconditional: the one synthesis
    // path creates both (#382).
    expect(resources.some((resource) => resource.Type === 'AWS::IAM::Role'
      && resource.Properties.RoleName === 'beta-anywear-tester-cleanup-task')).toBe(true);
    const cleanup = stageContract.filter((parameter) => parameter.Properties.Name === '/anywear/beta/cleanup_task_role_arn');
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0].Properties.Type).toBe('String');
    expect(cleanup[0].Properties.Value)
      .toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^CleanupTaskRole[A-F0-9]{8}$/), 'Arn'] });
    // The five reused published names and the one runtime-owned admission
    // parameter keep their existing single resource.
    for (const name of ['cognito_user_pool_id', 'cognito_client_id', 's3_bucket_name', 'qweather_api_host',
      'tester_allowlist', 'aws_region']) {
      expect(parameters.filter((parameter) => parameter.Properties.Name === `/anywear/beta/${name}`)).toHaveLength(1);
    }
    for (const stage of ['dev', 'prod']) {
      const other = Object.values(synthesizePlatform(stage).Resources) as any[];
      expect(other.filter((resource) => resource.Type === 'AWS::SSM::Parameter'
        && resource.Properties.Description?.includes('stage contract'))).toHaveLength(0);
    }

    expect(stageContractInputs('beta')).toEqual({
      vlmConfigArn: 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/doubao_vlm_config-FEH2DQ',
      cloudFrontPrefixListId: 'pl-14b2577d',
    });
    expect(() => stageContractInputs('prod')).toThrow(/requires explicit vlmConfigArn and cloudFrontPrefixListId/);
    expect(() => stageContractInputs('dev')).toThrow(/requires explicit vlmConfigArn and cloudFrontPrefixListId/);
  });

  it('keeps the live one-shot execution-role log-stream grant', () => {
    for (const stage of ['beta', 'prod'] as const) {
      const app = new cdk.App();
      const stack = new PlatformStack(app, `AnyWearPlatformStack-${stage}`, {
        artifactInputs, stage,
        env: { account: '650880818323', region: 'ap-east-1' },
      });
      const template = Template.fromStack(stack).toJSON();
      const roleId = Object.entries(template.Resources).find(([, resource]: [string, any]) => (
        resource.Type === 'AWS::IAM::Role'
          && resource.Properties.RoleName === `${stage}-anywear-one-shot-execution`
      ))?.[0];
      expect(roleId).toBeDefined();
      const policy = Object.values(template.Resources).find((resource: any) => (
        resource.Type === 'AWS::IAM::Policy'
          && resource.Properties.Roles?.length === 1
          && resource.Properties.Roles[0]?.Ref === roleId
      )) as any;
      expect(policy).toBeDefined();
      const [logGroupId] = Object.entries(template.Resources).find(([, resource]: [string, any]) => (
        resource.Type === 'AWS::Logs::LogGroup'
          && resource.Properties.LogGroupName === `/anywear/${stage}/one-shot`
      ))!;
      expect(logGroupId).toMatch(/^OneShotLogGroup[A-F0-9]{8}$/);
      const statements = policy.Properties.PolicyDocument.Statement;
      // The live role has exactly three statements; the third is the awslogs
      // stream grant that `AwsLogDriver.bind()` appended while the release slice
      // was synthesized in this app.
      expect(statements).toHaveLength(3);
      expect(statements[0].Action).toEqual(expect.arrayContaining([
        'ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer',
      ]));
      expect(statements[1]).toEqual({ Action: 'ecr:GetAuthorizationToken', Effect: 'Allow', Resource: '*' });
      expect(statements[2]).toEqual({
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Effect: 'Allow',
        // The live grant's ARN ends in `:*`. Reference the log group's
        // CloudFormation `Arn` attribute (which includes that suffix) instead of
        // a hand-written literal that can omit it.
        Resource: { 'Fn::GetAtt': [logGroupId, 'Arn'] },
      });
      expect(statements[2].Resource)
        .not.toBe(`arn:aws:logs:ap-east-1:650880818323:log-group:/anywear/${stage}/one-shot`);
    }
  });

  it('limits synthetic lifecycle message cleanup to the two Beta dead-letter queues', () => {
    const template = synthesizePlatform('beta');
    const lifecycleRoleId = Object.entries(template.Resources).find(([, resource]: [string, any]) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === 'beta-anywear-lifecycle-task'
    ))![0];
    const statements = (Object.values(template.Resources) as any[])
      .filter((resource) => resource.Type === 'AWS::IAM::Policy'
        && resource.Properties.Roles.some((role: any) => role.Ref === lifecycleRoleId))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((statement) => JSON.stringify(statement.Action).includes('sqs:ReceiveMessage'));
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toEqual(['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility']);
    const queueIds = statements[0].Resource.map((resource: any) => resource['Fn::GetAtt'][0]);
    expect(queueIds).toHaveLength(2);
    expect(queueIds.map((id: string) => template.Resources[id].Properties.QueueName).sort())
      .toEqual(['beta-anywear-auto-tagging-dlq', 'beta-anywear-vto-dlq']);
    expect(JSON.stringify(statements[0])).not.toContain('PurgeQueue');
    expect(JSON.stringify(statements[0].Resource)).not.toContain('*');
  });

  it('retains production storage and protects the database', () => {
    const template = synthesizePlatform('prod');
    const resources = Object.entries(template.Resources) as [string, any][];
    const bucket = resources.map(([, resource]) => resource).find(
      (resource) => resource.Type === 'AWS::S3::Bucket',
    ) as any;
    const [databaseId, database] = resources.find(
      ([, resource]) => resource.Type === 'AWS::RDS::DBCluster',
    )!;
    const writer = resources.find(([, resource]) => resource.Type === 'AWS::RDS::DBInstance'
      && resource.Properties.DBClusterIdentifier?.Ref === databaseId)?.[1];

    expect(bucket.DeletionPolicy).toBe('Retain');
    expect(database.DeletionPolicy).toBe('Retain');
    expect(database.Properties.DeletionProtection).toBe(true);
    expect(database.Properties.BackupRetentionPeriod).toBe(35);
    expect(database.Properties.PreferredBackupWindow).toBe('16:00-16:30');
    expect(database.Properties.StorageEncrypted).toBe(true);
    expect(writer.DeletionPolicy).toBe('Retain');
    expect(database.Properties.ServerlessV2ScalingConfiguration).toEqual({
      MinCapacity: 0.5,
      MaxCapacity: 2,
    });
  });

  // Issue #382: the Dev/Beta/Prod pipeline identities stay outside this
  // synthesis. Their only adoption path (the `legacyRoleSource=cdk` fixture) is
  // deleted, so Foundation must neither create nor import them; the reason and the
  // retirement entry point live in `lib/foundation-stack.ts`.
  it('never creates the Dev/Beta/Prod pipeline roles', () => {
    const template = synthesizeFoundation();
    const namedRoles = (Object.values(template.Resources) as any[])
      .filter((resource) => resource.Type === 'AWS::IAM::Role' && typeof resource.Properties?.RoleName === 'string')
      .map((resource) => resource.Properties.RoleName as string)
      .sort();
    expect(namedRoles.filter((name) => name.endsWith('-github-actions-pipeline-role'))).toEqual([]);
    // The seven dedicated Beta identities are the only named role trusts this stack
    // owns; the CDK OIDC custom-resource role stays unnamed. Issue #415 adds the
    // second sealed-artifact publisher.
    expect(namedRoles).toEqual([
      'beta-agent-artifact-role',
      'beta-client-publish-role',
      'beta-e2e-qualification-role',
      'beta-infra-deploy-role',
      'beta-infra-runtime-role',
      'beta-service-artifact-role',
      'beta-service-data-role',
    ]);
  });

  // Issue #266 step 24: every role trust carries exactly one subject, the
  // organization owner `anywear-ai@352675702`, with the repository half
  // (`@<repository id>`) unchanged from the step-8 transfer-window list. The
  // personal owner `git-malu@11473072` no longer authorizes any repository.
  it('trusts only the new owner subject on all seven synthesized role trusts', () => {
    const template = synthesizeFoundation();
    const subjectsOf = (roleName: string): string[] => {
      const role = (Object.values(template.Resources) as any[]).find((resource) => (
        resource.Type === 'AWS::IAM::Role' && resource.Properties?.RoleName === roleName));
      expect(role).toBeDefined();
      return [role.Properties.AssumeRolePolicyDocument.Statement[0]
        .Condition.StringEquals['token.actions.githubusercontent.com:sub']].flat();
    };
    const subject = (repository: string, id: number, stage: string): string =>
      `repo:anywear-ai@352675702/${repository}@${id}:environment:${stage}`;
    // The six dedicated Beta identities, each bound to its one repository id.
    // Issue #344: `beta-client-publish-role`'s trust moved to the Infra environment
    // with the publication; the role's grants are unchanged and the Client holds no
    // AWS principal.
    const dedicated: Record<string, string> = {
      'beta-infra-deploy-role': subject('AnyWear-Infra', 1409047265, 'beta'),
      'beta-infra-runtime-role': subject('AnyWear-Infra', 1409047265, 'beta'),
      'beta-service-data-role': subject('AnyWear-Service', 1158460323, 'beta'),
      'beta-service-artifact-role': subject('AnyWear-Service', 1158460323, 'service-artifacts'),
      // Issue #415: the second sealed-artifact producer's publication environment.
      'beta-agent-artifact-role': subject('AnyWear-Agent', 1487729267, 'anywear-agent-artifact-publication'),
      'beta-client-publish-role': subject('AnyWear-Infra', 1409047265, 'beta'),
      'beta-e2e-qualification-role': subject('AnyWear-E2E', 1317091305, 'beta'),
    };
    for (const [roleName, expected] of Object.entries(dedicated)) {
      expect(subjectsOf(roleName)).toEqual([expected]);
    }
    // No trust lists a second subject or the retired personal owner.
    for (const roleName of Object.keys(dedicated)) {
      const subjects = subjectsOf(roleName);
      expect(subjects.every((value) => /^repo:anywear-ai@352675702\//.test(value))).toBe(true);
      expect(new Set(subjects).size).toBe(subjects.length);
    }
  });
});

describe('Explicit infrastructure identity cutover', () => {
  const names = ['infra-deploy', 'infra-runtime', 'service-artifact', 'service-data', 'client-publish', 'e2e-qualification'];
  // Issue #158 step A adds the Service deployment identities. Their grants live
  // in Foundation, not in the Platform-side dedicated role map.
  const serviceDeployRoleNames = ['service-deploy', 'service-deploy-cfn'];
  const policiesFor = (template: any, name: string) => Object.values(template.Resources).filter((resource: any) =>
    ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type)
      && resource.Properties.Roles?.some((role: any) => role === `beta-${name}-role` || (role.Ref && template.Resources[role.Ref]?.Properties?.RoleName === `beta-${name}-role`))) as any[];
  const grantsFor = (template: any, name: string): any[] => policiesFor(template, name)
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const actionsFor = (template: any, name: string): string[] => grantsFor(template, name).flatMap((statement) =>
    [statement.Action].flat());

  // Issue #382: a stale caller must fail in synthesis instead of being mapped to
  // the one remaining shape. Both deleted context keys are refused by
  // `bin/infra.js` before a template is written, in the #133 style.
  it.each([
    ['identityPhase', 'legacy', 'identityPhase was removed'],
    ['identityPhase', 'retired', 'identityPhase was removed'],
    ['legacyRoleSource', 'external', 'legacyRoleSource was removed'],
    ['legacyRoleSource', 'cdk', 'legacyRoleSource was removed'],
  ])('refuses the removed synthesis context %s=%s before writing a template', (key, value, message) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'anywear-stale-context-'));
    try {
      let failure: any;
      try {
        execFileSync(process.execPath, [path.join(root, 'bin', 'infra.js')], {
          cwd: root, stdio: 'pipe', timeout: 120_000,
          env: { ...process.env, CDK_CONTEXT_JSON: JSON.stringify({ deployScope: 'egress', [key]: value }),
            CDK_OUTDIR: directory, CDK_DEFAULT_ACCOUNT: '650880818323', CDK_DEFAULT_REGION: 'ap-east-1',
            BILLING_REGION: 'us-east-1' },
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeDefined();
      expect(failure.status).not.toBe(0);
      expect(`${failure.stderr}${failure.stdout}`).toContain(message);
      expect(readdirSync(directory).filter((file) => file.endsWith('.template.json'))).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('synthesizes the cleanup role and its stage-contract parameter once', () => {
    const template = synthesizePlatform('beta');
    const resources = Object.values(template.Resources) as any[];
    const cleanupRole = resources.filter((resource) => resource.Type === 'AWS::IAM::Role'
      && resource.Properties.RoleName === 'beta-anywear-tester-cleanup-task');
    expect(cleanupRole).toHaveLength(1);
    expect(template.Outputs.CleanupTaskRoleArn).toBeDefined();
    const cleanupParameter = resources.filter((resource) => resource.Type === 'AWS::SSM::Parameter'
      && resource.Properties.Name === '/anywear/beta/cleanup_task_role_arn');
    expect(cleanupParameter).toHaveLength(1);
    // The description states the parameter's current meaning (#383): an SSM reader
    // meets this string, and a reword is one Platform template property.
    expect(cleanupParameter[0].Properties.Description).toBe(
      'AnyWear-Infra AnyWearRuntimeStack-beta stage contract: dedicated cleanup task role ARN; '
        + 'AnyWearPlatformStack-beta always creates the role');
    // The role's own policy and the six dedicated-role policies are the only
    // resources the removed phase used to add.
    const cleanupGrants = resources.filter((resource) => resource.Type === 'AWS::IAM::Policy'
      && JSON.stringify(resource.Properties.Roles).includes('CleanupTaskRole'));
    expect(cleanupGrants).toHaveLength(1);
  });

  it('separates artifact, data, Client, runtime and qualification capabilities', () => {
    const template = synthesizePlatform('beta');
    const artifactActions = actionsFor(synthesizeFoundation(), 'service-artifact');
    expect(artifactActions).toContain('ecr:PutImage');
    expect(artifactActions.every((action) => action.startsWith('ecr:'))).toBe(true);
    for (const name of ['service-artifact', 'service-data', 'client-publish', 'e2e-qualification', 'infra-runtime']) {
      expect(actionsFor(template, name)).not.toContain('sts:AssumeRole');
      expect(actionsFor(template, name)).not.toContain('cloudformation:CreateChangeSet');
    }
    const clientActions = actionsFor(template, 'client-publish');
    expect(clientActions).toContain('s3:PutObject');
    expect(clientActions).toContain('cloudfront:CreateInvalidation');
    expect(clientActions.every((action) => ['cloudformation:DescribeStacks', 'ssm:GetParameter', 'ssm:GetParameters',
      's3:ListBucket', 's3:GetBucketLocation', 's3:GetObject', 's3:PutObject', 's3:DeleteObject',
      'cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'].includes(action))).toBe(true);
    const clientWrites = grantsFor(template, 'client-publish').filter((grant) =>
      [grant.Action].flat().some((action) => ['s3:PutObject', 's3:DeleteObject', 'cloudfront:CreateInvalidation'].includes(action)));
    expect(JSON.stringify(clientWrites)).toContain('AnyWearClientBucket');
    expect(JSON.stringify(clientWrites)).toContain('AnyWearClientDistribution');
    expect(JSON.stringify(clientWrites)).not.toContain('AnyWearWardrobeBucket');
    for (const [name, families] of [['service-data', ['verify', 'tester-cleanup']],
      ['e2e-qualification', ['artifact-verify']]] as const) {
      const registration = grantsFor(template, name).filter((grant) => [grant.Action].flat().includes('ecs:RegisterTaskDefinition'));
      expect(registration).toHaveLength(1);
      const resources = JSON.stringify(registration[0].Resource);
      for (const family of families) expect(resources).toContain(`beta-anywear-${family}:*`);
      expect([registration[0].Resource].flat()).toHaveLength(families.length);
      expect(resources).not.toContain('beta-anywear-api');
      expect(resources).not.toContain('beta-anywear-worker');
    }
    // The selection/deployment records are emitted as artifacts and never
    // written. This negative assertion is what stops the grant returning.
    const runtimePuts = grantsFor(template, 'infra-runtime')
      .filter((grant) => [grant.Action].flat().includes('ssm:PutParameter'));
    for (const record of ['/anywear/beta/infra_selection', '/anywear/beta/infra_deployment']) {
      expect(JSON.stringify(runtimePuts.map((grant) => grant.Resource))).not.toContain(record);
    }
    // Round 15: the observe path's first exercise of the stage-contract SSM
    // surface. The Workload conversion made the release slice read every value
    // under `/anywear/beta/`, and the E2E qualification observer validates every
    // value under the prefix against the platform record, so the runtime and E2E
    // principals both get the prefix read on top of the nine pre-contract named
    // reads. Pin the effective authorization (the CDK CLI merges statements with
    // equal actions, so statement packing is not the contract): exactly the two
    // read actions, exactly the prefix plus the nine names on both prefix readers,
    // the unchanged nine-name surface on the deploy neighbour, and the whole
    // write/delete/version negative inventory.
    const resolvePolicyArn = (value: any): any => {
      if (Array.isArray(value)) return value.map(resolvePolicyArn);
      if (value?.['Fn::Join']) {
        const [separator, parts] = value['Fn::Join'];
        return parts.map((part: any) => resolvePolicyArn(part)).join(separator);
      }
      if (value?.Ref === 'AWS::Partition') return 'aws';
      if (value?.Ref === 'AWS::Region') return 'ap-east-1';
      if (value?.Ref === 'AWS::AccountId') return '650880818323';
      return value;
    };
    const preContractParameters = ['cognito_user_pool_id', 'cognito_client_id', 'aws_region', 's3_bucket_name',
      'qweather_api_host', 'tester_allowlist', 'infra_selection', 'infra_deployment']
      .map((parameter) => `arn:aws:ssm:ap-east-1:650880818323:parameter/anywear/beta/${parameter}`).sort();
    const stageContractPrefix = 'arn:aws:ssm:ap-east-1:650880818323:parameter/anywear/beta/*';
    const ssmInventory = (name: string) => {
      const statements = grantsFor(template, name)
        .filter((grant) => [grant.Action].flat().some((action) => action.startsWith('ssm:')));
      expect(statements.length).toBeGreaterThan(0);
      for (const grant of statements) expect(grant.Effect).toBe('Allow');
      const actions = [...new Set(statements.flatMap((grant) => [grant.Action].flat()))].sort();
      // Statement packing is not the contract: the CDK CLI merges statements
      // with equal actions, and one ARN may appear in several statements (the
      // prefix ARN backs both the named reads and the stage-contract prefix read).
      const resources = [...new Set(statements.flatMap((grant) => [grant.Resource].flat().map(resolvePolicyArn)))].sort();
      return { actions, resources };
    };
    expect(ssmInventory('infra-runtime')).toEqual({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [...preContractParameters, stageContractPrefix].sort(),
    });
    // The E2E gate role reads the same stage-contract prefix the runtime observer
    // does. Issue #358 removed its `ssm:GetParametersByPath` discovery read with
    // the rest of the deleted snapshot surface; removing or widening the remaining
    // prefix grant fails here.
    expect(ssmInventory('e2e-qualification')).toEqual({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [...preContractParameters, stageContractPrefix].sort(),
    });
    expect(ssmInventory('infra-deploy')).toEqual({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: preContractParameters,
    });
    for (const name of ['infra-runtime', 'e2e-qualification']) {
      for (const forbidden of ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:DeleteParameters',
        'ssm:PutParameterVersion', 'ssm:DescribeParameters', 'ssm:*']) {
        expect(actionsFor(template, name)).not.toContain(forbidden);
      }
    }
    // Issue #358: `ssm:GetParametersByPath` served the deleted snapshot observer and
    // belongs to no principal any more; the runtime, deploy and E2E principals keep
    // only the named and prefix `GetParameter(s)` reads.
    for (const name of ['infra-runtime', 'infra-deploy', 'e2e-qualification']) {
      expect(actionsFor(template, name)).not.toContain('ssm:GetParametersByPath');
    }
    const passRoles = grantsFor(template, 'e2e-qualification').find((grant) => [grant.Action].flat().includes('iam:PassRole'));
    expect([passRoles.Resource].flat()).toHaveLength(2);
    for (const forbidden of ['MigrationTaskRole', 'LifecycleTaskRole', 'CleanupTaskRole']) expect(JSON.stringify(passRoles)).not.toContain(forbidden);
    const dataPassRoles = grantsFor(template, 'service-data').find((grant) => [grant.Action].flat().includes('iam:PassRole'));
    expect(JSON.stringify(dataPassRoles)).toContain('CleanupTaskRole');
    expect(JSON.stringify(dataPassRoles)).not.toContain('LifecycleTaskRole');
    const cleanupPolicy = (Object.values(template.Resources) as any[]).find(resource => resource.Type === 'AWS::IAM::Policy' && JSON.stringify(resource.Properties.Roles).includes('CleanupTaskRole'));
    expect(JSON.stringify(cleanupPolicy)).not.toContain('ssm:');
    expect(JSON.stringify(cleanupPolicy)).not.toContain('cognito-idp:');
    // Issue #185: the operator cleanup's caller-side identity phase preflights
    // the captured identity with a read-only AdminGetUser and deletes exactly
    // that user, so the data role holds exactly the two Cognito actions on the
    // Beta user pool. No ListUsers, no account-wide listing, and the fixed
    // cleanup task role stays DB/DLQ-only.
    const userPoolId = (Object.entries(template.Resources) as [string, any][])
      .find(([, resource]) => resource.Type === 'AWS::Cognito::UserPool')?.[0];
    expect(userPoolId).toBeDefined();
    const cognitoGrants = grantsFor(template, 'service-data')
      .filter((grant) => [grant.Action].flat().some((action) => action.startsWith('cognito-idp:')));
    expect(cognitoGrants.length).toBeGreaterThan(0);
    for (const grant of cognitoGrants) expect(grant.Effect).toBe('Allow');
    expect([...new Set(cognitoGrants.flatMap((grant) => [grant.Action].flat()))].sort())
      .toEqual(['cognito-idp:AdminDeleteUser', 'cognito-idp:AdminGetUser']);
    expect([...new Set(cognitoGrants.flatMap((grant) => [grant.Resource].flat()))])
      .toEqual([{ 'Fn::GetAtt': [userPoolId, 'Arn'] }]);
    const e2eRegistration = grantsFor(template, 'e2e-qualification')
      .find((grant) => [grant.Action].flat().includes('ecs:RegisterTaskDefinition'));
    expect(JSON.stringify(e2eRegistration.Resource)).not.toContain('beta-anywear-lifecycle:');

    // Issue #95 sizing pre-flight read. The qualification principal had no
    // Application Auto Scaling grant, so its opt-in sizing stage failed before
    // any paid workload started. The grant stays on the E2E principal, stays
    // read-only, and stays bound to the Beta region.
    const scalableTargetId = 'application-autoscaling:DescribeScalableTargets';
    const scalableTargetGrants = grantsFor(template, 'e2e-qualification')
      .filter((grant) => [grant.Action].flat().includes(scalableTargetId));
    expect(scalableTargetGrants).toHaveLength(1);
    expect([scalableTargetGrants[0].Action].flat()).toEqual([scalableTargetId]);
    expect(scalableTargetGrants[0].Effect).toBe('Allow');
    expect(scalableTargetGrants[0].Condition).toEqual({ StringEquals: { 'aws:RequestedRegion': { Ref: 'AWS::Region' } } });
    // Resolve the region/account/partition tokens so this pins the exact ARN.
    const scalableResource = (values: any): string => values['Fn::Join'][1]
      .map((part: any) => (part.Ref === 'AWS::Partition' ? 'aws' : part.Ref === 'AWS::Region' ? 'ap-east-1'
        : part.Ref === 'AWS::AccountId' ? '650880818323' : part)).join(values['Fn::Join'][0]);
    expect(scalableResource(scalableTargetGrants[0].Resource))
      .toBe('arn:aws:application-autoscaling:ap-east-1:650880818323:scalable-target/*');
    expect(policiesFor(template, 'e2e-qualification')
      .filter((policy) => JSON.stringify(policy.Properties.PolicyDocument).includes(scalableTargetId)))
      .toHaveLength(1);
    // Widening either the shared helper or a neighbor's grants would fail here.
    for (const name of names) {
      expect(actionsFor(template, name).filter((action) => action.startsWith('application-autoscaling:')))
        .toEqual(name === 'e2e-qualification' ? [scalableTargetId] : []);
    }
    expect(actionsFor(synthesizePlatform('beta'), 'infra-deploy')).not.toContain(scalableTargetId);
    const pipelineBetaActions = (Object.values(synthesizePlatform('beta').Resources) as any[])
      .filter((resource) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type)
        && JSON.stringify(resource.Properties.Roles).includes('beta-github-actions-pipeline-role'))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .flatMap((statement: any) => [statement.Action].flat());
    for (const forbidden of ['application-autoscaling:RegisterScalableTarget', 'application-autoscaling:PutScalingPolicy',
      'application-autoscaling:DeleteScalingPolicy', 'application-autoscaling:DeregisterScalableTarget',
      'application-autoscaling:TagResource']) {
      expect(actionsFor(template, 'e2e-qualification')).not.toContain(forbidden);
      expect(actionsFor(template, 'infra-runtime')).not.toContain(forbidden);
      expect(pipelineBetaActions).not.toContain(forbidden);
    }
  });

  it('grants the E2E gate role exactly the surviving runtime read and none of the deleted snapshot grants', () => {
    // Issue #358 step 4: the seven discovery families that existed only for the
    // deleted full-resource snapshot are gone, and the one surviving CloudFormation
    // reader — `cleanup-capability.mjs`, which reads the Runtime stack's outputs —
    // is scoped to the one Runtime stack in the application region. This policy is
    // source-only until an authorized deploy-platform applies it; the test asserts
    // the CDK source, not live IAM.
    const env = { account: '650880818323', region: 'ap-east-1' };
    const app = new cdk.App({ context: cdkConfig.context });
    const template = Template.fromStack(new PlatformStack(app, 'AnyWearPlatformStack-beta', {
      stage: 'beta', env, artifactInputs,
    })).toJSON();
    const resolvePolicyArn = (value: any): any => {
      if (Array.isArray(value)) return value.map(resolvePolicyArn);
      if (value?.['Fn::Join']) {
        const [separator, parts] = value['Fn::Join'];
        return parts.map((part: any) => resolvePolicyArn(part)).join(separator);
      }
      if (value?.Ref === 'AWS::Partition') return 'aws';
      if (value?.Ref === 'AWS::Region') return 'ap-east-1';
      if (value?.Ref === 'AWS::AccountId') return '650880818323';
      return value;
    };
    const forAction = (action: string) => grantsFor(template, 'e2e-qualification')
      .filter((grant) => [grant.Action].flat().includes(action));
    // The seven deleted discovery families are absent from the E2E policy.
    for (const deleted of ['cloudformation:ListStacks', 'cloudformation:GetTemplate',
      'cloudformation:ListStackResources', 'lambda:GetFunction', 'lambda:GetFunctionConfiguration',
      'lambda:ListFunctions', 'sqs:GetQueueAttributes', 'sqs:ListQueues',
      'cloudfront:ListDistributions', 'ssm:GetParametersByPath']) {
      expect(actionsFor(template, 'e2e-qualification')).not.toContain(deleted);
    }
    // The surviving CloudFormation reads: DescribeStacks on the Runtime stack
    // (cleanup capability output) and, since issue #566, the Platform stack's
    // `E2eTestControlVersionArn` output. Both are in the application region, with
    // no condition block.
    const stackReads = forAction('cloudformation:DescribeStacks');
    expect(stackReads).toHaveLength(1);
    expect([stackReads[0].Action].flat()).toEqual(['cloudformation:DescribeStacks']);
    expect([stackReads[0].Resource].flat().map(resolvePolicyArn))
      .toEqual(['arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearPlatformStack-beta/*',
        'arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearRuntimeStack-beta/*']);
    expect(stackReads[0].Condition).toBeUndefined();
    // The surviving read surface is read-only on every statement.
    for (const forbidden of ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:DeleteParameters',
      'ssm:PutParameterVersion', 'cloudformation:CreateStack', 'cloudformation:UpdateStack',
      'cloudformation:DeleteStack', 'lambda:CreateFunction', 'lambda:UpdateFunctionCode', 'lambda:DeleteFunction',
      'sqs:CreateQueue', 'sqs:DeleteQueue', 'sqs:PurgeQueue', 'cloudfront:CreateDistribution',
      'cloudfront:UpdateDistribution', 'cloudfront:DeleteDistribution']) {
      expect(actionsFor(template, 'e2e-qualification')).not.toContain(forbidden);
    }
    // The deleted discovery actions stay off the runtime and deploy principals too.
    for (const name of ['infra-runtime', 'infra-deploy']) {
      for (const action of ['ssm:GetParametersByPath', 'cloudformation:ListStacks', 'lambda:ListFunctions',
        'sqs:ListQueues', 'cloudfront:ListDistributions']) {
        expect(actionsFor(template, name)).not.toContain(action);
      }
    }
    // The role keeps the reads its live callers need: the two log groups, the
    // wardrobe object, the dead-letter queue, CloudTrail and the autoscaling read.
    expect(actionsFor(template, 'e2e-qualification')).toEqual(expect.arrayContaining([
      'logs:FilterLogEvents', 's3:GetObject', 'sqs:ReceiveMessage', 'sqs:ChangeMessageVisibility',
      'cloudtrail:LookupEvents', 'application-autoscaling:DescribeScalableTargets',
      'cognito-idp:AdminCreateUser', 'ecs:DescribeServices', 'ecr:DescribeImages',
    ]));
    // The Platform-side inline policy still fits the aggregate quota; the
    // cross-stack aggregate (Platform + Foundation) is pinned separately.
    const e2eBytes = policiesFor(template, 'e2e-qualification').reduce((size, policy) => size
      + Buffer.byteLength(JSON.stringify(policyValueUpperBound(policy.Properties.PolicyDocument, template))), 0);
    expect(e2eBytes).toBeLessThan(10240);
  });

  it('grants the cleanup task role exactly the #217 wardrobe-object statements and no Cognito action', () => {
    const template = synthesizePlatform('beta');
    const [roleId] = (Object.entries(template.Resources) as [string, any][]).find(([, resource]) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === 'beta-anywear-tester-cleanup-task'))!;
    expect(roleId).toMatch(/^CleanupTaskRole[A-F0-9]{8}$/);
    const policies = (Object.values(template.Resources) as any[]).filter((resource) => (
      resource.Type === 'AWS::IAM::Policy' && JSON.stringify(resource.Properties.Roles) === JSON.stringify([{ Ref: roleId }])));
    expect(policies).toHaveLength(1);
    const statements = policies[0].Properties.PolicyDocument.Statement;
    const bucketId = (Object.entries(template.Resources) as [string, any][]).find(([, resource]) => (
      resource.Type === 'AWS::S3::Bucket'
        && JSON.stringify(resource.Properties.BucketName ?? '').includes('anywear-wardrobe-bucket')))?.[0];
    expect(bucketId).toBeDefined();
    const objectArn = (prefix: string) => ({
      'Fn::Join': ['', [{ 'Fn::GetAtt': [bucketId, 'Arn'] }, `/${prefix}`]],
    });
    // Issue #217: the versioned cleanup operation's `cleanupTesterRecords` deletes
    // each captured user's objects under the cleaned prefixes and lists only
    // those prefixes. Issue #311 adds the VTO result objects under
    // `outfit-generations/<sub>/` and the VTO staging objects under
    // `task-attempts/vto/<vto_id>/`. Issue #566 adds the exact-subject
    // `chat-attachments/<sub>/` prefix. The statements stay split: delete on the
    // object ARNs, list on the bucket ARN under the `s3:prefix` condition.
    const s3Statements = statements.filter((statement: any) => JSON.stringify(statement.Action).includes('"s3:'));
    expect(s3Statements).toEqual([
      { Action: 's3:DeleteObject', Effect: 'Allow',
        Resource: [objectArn('wearable-items/*'), objectArn('base-photos/*'),
          objectArn('outfit-generations/*'), objectArn('task-attempts/vto/*'),
          objectArn('chat-attachments/*')] },
      { Action: 's3:ListBucket', Effect: 'Allow', Resource: { 'Fn::GetAtt': [bucketId, 'Arn'] },
        Condition: { StringLike: { 's3:prefix': ['wearable-items/*', 'base-photos/*',
          'outfit-generations/*', 'task-attempts/vto/*', 'chat-attachments/*'] } } },
    ]);
    // The pre-#217 grants are retained ahead of the two S3 statements: the
    // database-secret read and the three-dead-letter-queue statement.
    expect(statements).toHaveLength(4);
    expect(statements[0].Action).toContain('secretsmanager:GetSecretValue');
    expect(statements[1].Action).toEqual(
      ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility']);
    const deadLetterQueueNames = statements[1].Resource.map((resource: any) => template.Resources[resource['Fn::GetAtt'][0]]
      .Properties.QueueName).sort();
    // Issue #7 adds the image-derivatives dead-letter queue to the same drain
    // statement: the cleanup sweep must be able to receive, delete and extend the
    // visibility of a dead letter from every durable task family.
    expect(deadLetterQueueNames).toEqual([
      'beta-anywear-auto-tagging-dlq', 'beta-anywear-image-derivatives-dlq', 'beta-anywear-vto-dlq',
    ]);
    // The fixed cleanup task role carries no Cognito action and no SSM statement.
    const phasedRole = (Object.entries(template.Resources) as [string, any][]).find(([, resource]) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === 'beta-anywear-tester-cleanup-task'))![0];
    const phasedPolicies = (Object.values(template.Resources) as any[]).filter((resource) => (
      resource.Type === 'AWS::IAM::Policy'
        && JSON.stringify(resource.Properties.Roles) === JSON.stringify([{ Ref: phasedRole }])));
    expect(phasedPolicies).toHaveLength(1);
    expect(JSON.stringify(phasedPolicies[0])).not.toContain('cognito-idp:');
    expect(JSON.stringify(phasedPolicies[0])).not.toContain('cognito:');
    expect(JSON.stringify(phasedPolicies[0])).not.toContain('ssm:');
    // The exact chat-attachments prefix is a cleanup-job object scope only: the
    // retained wardrobe bucket keeps only the two existing lifecycle rules and
    // gains no shared-prefix expiry rule.
    expect(JSON.stringify(template.Resources[bucketId!].Properties.LifecycleConfiguration ?? {}))
      .not.toContain('chat-attachments');
  });

  // Issue #321: the `rearm-object-deletion` one-shot runs on the existing lifecycle
  // task role and its one drain pass issues a HeadBucket probe, one HeadObject per
  // key and one DeleteObject against the row's recorded bucket. The grant is two
  // statements on the stage's wardrobe bucket only — object read/delete scoped to
  // the `outfit-generations/*` object ARNs, and `s3:ListBucket` on the bucket ARN
  // **without** a condition, because `HeadBucket` requires that action and carries
  // no `s3:prefix`; a conditioned grant would deny the probe. The two statements are
  // added to the four the role already carried.
  it('grants the lifecycle task exactly the re-arm wardrobe-bucket statements', () => {
    const template = synthesizePlatform('beta');
    const [roleId] = (Object.entries(template.Resources) as [string, any][]).find(([, resource]) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === 'beta-anywear-lifecycle-task'))!;
    expect(roleId).toMatch(/^LifecycleTaskRole[A-F0-9]{8}$/);
    const policies = (Object.values(template.Resources) as any[]).filter((resource) => (
      resource.Type === 'AWS::IAM::Policy'
        && JSON.stringify(resource.Properties.Roles) === JSON.stringify([{ Ref: roleId }])));
    expect(policies).toHaveLength(1);
    const statements = policies[0].Properties.PolicyDocument.Statement;
    const bucketId = (Object.entries(template.Resources) as [string, any][]).find(([, resource]) => (
      resource.Type === 'AWS::S3::Bucket'
        && JSON.stringify(resource.Properties.BucketName ?? '').includes('anywear-wardrobe-bucket')))?.[0];
    expect(bucketId).toBeDefined();
    const objectArn = (prefix: string) => ({
      'Fn::Join': ['', [{ 'Fn::GetAtt': [bucketId, 'Arn'] }, `/${prefix}`]],
    });
    const s3Statements = statements.filter((statement: any) => JSON.stringify(statement.Action).includes('"s3:'));
    expect(s3Statements).toEqual([
      // The write/read surface stays scoped to the `outfit-generations/*` objects:
      // no bucket-wide `DeleteObject` is granted.
      { Action: ['s3:GetObject', 's3:DeleteObject'], Effect: 'Allow',
        Resource: objectArn('outfit-generations/*') },
      // `HeadBucket` carries no `s3:prefix`, so this grant cannot be conditioned:
      // the statement is exactly the action and the bucket ARN, nothing else.
      { Action: 's3:ListBucket', Effect: 'Allow', Resource: { 'Fn::GetAtt': [bucketId, 'Arn'] } },
    ]);
    // The four pre-existing grants are untouched: the database secret read, one
    // SSM statement on the Beta admission parameters and the two SQS statements.
    expect(statements).toHaveLength(6);
    expect(statements[0].Action).toContain('secretsmanager:GetSecretValue');
    expect(statements[1].Action).toEqual(['ssm:GetParameter', 'ssm:GetParameters', 'ssm:PutParameter']);
    expect(statements[2].Action).toBe('sqs:GetQueueAttributes');
    expect(statements[3].Action).toEqual(
      ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility']);
    // No other S3 action, bucket or wildcard resource exists on this role, and the
    // grant is not a second role: the role name and its trust are unchanged. The
    // only object-prefix resource is the one delete/read ARN; the ListBucket
    // statement carries no condition (the HeadBucket probe cannot satisfy one).
    for (const statement of statements) {
      expect(JSON.stringify(statement.Action)).not.toContain('s3:*');
      expect(JSON.stringify(statement.Resource ?? '')).not.toContain('"*"');
    }
    expect(statements.flatMap((statement: any) => [statement.Resource ?? []].flat())
      .filter((resource: any) => JSON.stringify(resource).includes('outfit-generations')))
      .toEqual([objectArn('outfit-generations/*')]);
    const listStatement = statements.find((statement: any) => statement.Action === 's3:ListBucket');
    expect(listStatement.Condition).toBeUndefined();
    expect(Object.keys(listStatement).sort()).toEqual(['Action', 'Effect', 'Resource']);
    // The role exists only in Beta; a Production synthesis creates no lifecycle
    // task role and no wardrobe-bucket grant for one.
    const prod = synthesizePlatform('prod');
    expect(Object.values(prod.Resources).some((resource: any) => resource.Type === 'AWS::IAM::Role'
      && resource.Properties.RoleName === 'beta-anywear-lifecycle-task')).toBe(false);
    expect(JSON.stringify(prod)).not.toContain('outfit-generations/*');
  });

  it('grants the E2E qualification role exactly the #217 read-only CloudTrail lookup', () => {
    const template = synthesizePlatform('beta');
    const e2ePolicies = (Object.entries(template.Resources) as [string, any][]).filter(([, resource]) => (
      resource.Type === 'AWS::IAM::Policy'
        && JSON.stringify(resource.Properties.Roles) === JSON.stringify(['beta-e2e-qualification-role'])));
    expect(e2ePolicies).toHaveLength(1);
    const [policyId, policy] = e2ePolicies[0];
    expect(policyId).toMatch(/^E2EQualificationRoleDedicatedPolicy[A-F0-9]{8}$/);
    // Issue #217: the E2E `reconcile` operation reads the Beta pool's
    // `AdminCreateUser` CloudTrail events over its 7-day lookback. The action has
    // no resource-level scope, so the region condition is the bound.
    const cloudTrail = policy.Properties.PolicyDocument.Statement
      .filter((statement: any) => JSON.stringify(statement.Action).includes('cloudtrail:'));
    expect(cloudTrail).toEqual([{
      Action: 'cloudtrail:LookupEvents',
      Effect: 'Allow',
      Resource: '*',
      Condition: { StringEquals: { 'aws:RequestedRegion': { Ref: 'AWS::Region' } } },
    }]);
    // Exactly that one CloudTrail action and no account-wide Cognito listing.
    expect(actionsFor(template, 'e2e-qualification').filter((action) => action.startsWith('cloudtrail:')))
      .toEqual(['cloudtrail:LookupEvents']);
    expect(JSON.stringify(policy)).not.toContain('cloudtrail:StartLogging');
    expect(actionsFor(template, 'e2e-qualification')).not.toContain('cognito-idp:ListUsers');
  });

  it('constrains CDK assumption to the reviewed bootstrap roles and regions', () => {
    const foundation = synthesizeFoundation();
    const statements = (Object.values(foundation.Resources) as any[]).filter((resource) => resource.Type === 'AWS::IAM::Policy')
      .flatMap((resource) => resource.Properties.PolicyDocument.Statement);
    const assumptions = statements.filter((statement) => [statement.Action].flat().includes('sts:AssumeRole'));
    const dedicated = assumptions.find((statement) => JSON.stringify(statement.Resource).includes('cdk-hnb659fds-deploy-role'));
    expect(dedicated).toBeDefined();
    expect([dedicated.Resource].flat()).toHaveLength(6);
    expect(JSON.stringify(dedicated.Resource)).not.toContain('image-publishing');
    expect(JSON.stringify(dedicated.Resource)).not.toContain('cfn-exec');
    expect(JSON.stringify(dedicated.Resource)).not.toContain('cdk-*');
  });

  it('keeps every dedicated role within the aggregate IAM inline policy quota', () => {
    const env = { account: '650880818323', region: 'ap-east-1' };
    const app = new cdk.App({ context: cdkConfig.context });
    const foundationStack = new FoundationStack(app, 'AnyWearFoundationStack', {
      env,
    });
    const platformStack = new PlatformStack(app, 'AnyWearPlatformStack-beta', {
      stage: 'beta', env, artifactInputs,
    });
    const foundation = Template.fromStack(foundationStack).toJSON();
    const platform = Template.fromStack(platformStack).toJSON();
    for (const name of [...names]) {
      const local = policiesFor(platform, name);
      const roleId = Object.entries(foundation.Resources).find(([, resource]: [string, any]) =>
        resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === `beta-${name}-role`)![0];
      const base = (Object.values(foundation.Resources) as any[]).filter((resource) => resource.Type === 'AWS::IAM::Policy'
        && resource.Properties.Roles?.some((role: any) => role.Ref === roleId));
      const bytes = local.reduce((size, policy) => size + Buffer.byteLength(JSON.stringify(
        policyValueUpperBound(policy.Properties.PolicyDocument, platform))), 0)
        + base.reduce((size, policy) => size + Buffer.byteLength(JSON.stringify(policy.Properties.PolicyDocument)), 0);
      expect(bytes).toBeLessThan(10240);
    }
  });

  it('activates rollback retention only explicitly and preserves the original any-image threshold', () => {
    for (const stage of ['beta', 'prod']) {
      const app = new cdk.App();
      const protectedStack = new PlatformStack(app, `AnyWearPlatformStack-${stage}`, {
        stage, artifactInputs, ecrImageRetention: true,
      });
      const template = Template.fromStack(protectedStack).toJSON();
      const repository = (Object.values(template.Resources) as any[]).find((resource) => resource.Type === 'AWS::ECR::Repository'
        && resource.Properties.RepositoryName === `${stage}-anywear-service`);
      const policy = JSON.parse(repository.Properties.LifecyclePolicy.LifecyclePolicyText);
      expect(policy.rules).toHaveLength(2);
      expect(policy.rules[0]).toEqual(expect.objectContaining({ rulePriority: 1,
        selection: { tagStatus: 'tagged', tagPrefixList: ['protected-service-'],
          countType: 'imageCountMoreThan', countNumber: 1000 }, action: { type: 'expire' } }));
      expect(policy.rules[1]).toEqual(expect.objectContaining({ rulePriority: 2,
        selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: stage === 'beta' ? 30 : 100 },
        action: { type: 'expire' } }));
      const original = (Object.values(synthesizePlatform(stage).Resources) as any[])
        .find((resource) => resource.Type === 'AWS::ECR::Repository'
          && resource.Properties.RepositoryName === `${stage}-anywear-service`);
      const originalPolicy = JSON.parse(original.Properties.LifecyclePolicy.LifecyclePolicyText);
      expect(originalPolicy.rules).toHaveLength(1);
      expect(originalPolicy.rules[0].selection).toEqual({ tagStatus: 'any',
        countType: 'imageCountMoreThan', countNumber: stage === 'beta' ? 30 : 100 });
    }
  });
});

describe('Issue #566 Beta E2E provisioning function and cleanup S3 extension', () => {
  const env = { account: '650880818323', region: 'ap-east-1' };
  const betaTemplate = (): Record<string, any> => {
    const app = new cdk.App({ context: cdkConfig.context });
    return Template.fromStack(new PlatformStack(app, 'AnyWearPlatformStack-beta', {
      stage: 'beta', env, artifactInputs,
    })).toJSON();
  };
  const functionEntry = (template: Record<string, any>): [string, any] => {
    const entries = (Object.entries(template.Resources) as [string, any][])
      .filter(([, resource]) => resource.Type === 'AWS::Lambda::Function'
        && resource.Properties.FunctionName === 'beta-anywear-e2e-test-control');
    expect(entries).toHaveLength(1);
    return entries[0];
  };
  const roleStatements = (template: Record<string, any>, roleId: string): any[] => (
    Object.values(template.Resources) as any[]
  )
    .filter((resource) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type))
    .filter((policy) => (policy.Properties.Roles ?? []).some((role: any) => role?.Ref === roleId))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const renderArn = (value: any): any => {
    if (Array.isArray(value)) return value.map(renderArn);
    if (value?.['Fn::Join']) {
      const [separator, parts] = value['Fn::Join'];
      return parts.map((part: any) => renderArn(part)).join(separator);
    }
    if (value?.Ref === 'AWS::Partition') return 'aws';
    if (value?.Ref === 'AWS::Region') return 'ap-east-1';
    if (value?.Ref === 'AWS::AccountId') return '650880818323';
    return value;
  };

  it('adds exactly one Beta-only provisioning function with the reviewed environment, VPC/DB wiring, logs and version output', () => {
    const template = betaTemplate();
    const [functionId, fn] = functionEntry(template);
    expect(fn.Properties.Runtime).toBe('nodejs24.x');
    expect(fn.Properties.Handler).toBe('index.handler');
    expect(fn.Properties.Timeout).toBe(30);
    expect(fn.Properties.Code).toEqual(expect.objectContaining({
      S3Bucket: expect.any(String), S3Key: expect.stringMatching(/\.zip$/),
    }));
    // The function runs only in the existing Beta Private tier that the Base
    // stack owns and the Egress stack NAT-routes while Beta runs. The Isolated
    // tier has no NAT route and no Cognito or Secrets Manager endpoints, so the
    // handler's AdminGetUser and secret read must not select it. No new VPC
    // endpoint, NAT gateway, public subnet or new network path is created.
    expect(fn.Properties.VpcConfig.SubnetIds).toHaveLength(2);
    for (const subnet of fn.Properties.VpcConfig.SubnetIds) {
      expect(subnet.Ref).toMatch(/^AnyWearVpcPrivateSubnet[12]Subnet[0-9A-F]{8}$/);
    }
    expect(JSON.stringify(fn.Properties.VpcConfig.SubnetIds)).not.toContain('Isolated');
    expect(JSON.stringify(fn.Properties.VpcConfig.SubnetIds)).not.toContain('Public');
    expect((Object.values(template.Resources) as any[])
      .some((resource) => ['AWS::EC2::VPCEndpoint', 'AWS::EC2::NatGateway'].includes(resource.Type))).toBe(false);
    expect(fn.Properties.VpcConfig.SecurityGroupIds).toHaveLength(1);
    const variables = fn.Properties.Environment.Variables;
    expect(Object.keys(variables).sort()).toEqual([
      'COGNITO_USER_POOL_ID', 'DB_HOST', 'DB_NAME', 'DB_PORT', 'DB_SECRET_ARN', 'STAGE',
    ]);
    expect(variables.STAGE).toBe('beta');
    expect(variables.DB_NAME).toBe('anywear');
    expect(variables.COGNITO_USER_POOL_ID).toEqual({ Ref: expect.stringMatching(/^AnyWearUserPool/) });
    expect(variables.DB_SECRET_ARN).toEqual({ Ref: expect.stringMatching(/^AnyWearDatabaseSecretAttachment/) });
    expect(variables.DB_HOST).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^AnyWearDatabase/), 'Endpoint.Address'] });
    expect(variables.DB_PORT).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^AnyWearDatabase/), 'Endpoint.Port'] });
    // The database security group admits only the function's own security group on
    // the Aurora port.
    const lambdaSecurityGroup = fn.Properties.VpcConfig.SecurityGroupIds[0]['Fn::GetAtt'][0];
    const databaseIngress = (Object.entries(template.Resources) as [string, any][])
      .filter(([, resource]) => resource.Type === 'AWS::EC2::SecurityGroupIngress')
      .filter(([, resource]) => resource.Properties.Description === 'E2E test control to PostgreSQL');
    expect(databaseIngress).toHaveLength(1);
    expect(databaseIngress[0][1].Properties).toEqual(expect.objectContaining({
      FromPort: 5432, ToPort: 5432, IpProtocol: 'tcp',
      SourceSecurityGroupId: { 'Fn::GetAtt': [lambdaSecurityGroup, 'GroupId'] },
      GroupId: { 'Fn::GetAtt': [expect.stringMatching(/^AnyWearDatabaseSecurityGroup/), 'GroupId'] },
    }));
    // The Beta retention helper gives the CDK-managed log group the reviewed
    // two-week retention.
    const logGroup = (Object.entries(template.Resources) as [string, any][])
      .find(([, resource]) => resource.Type === 'AWS::Logs::LogGroup'
        && JSON.stringify(resource.Properties.LogGroupName).includes(`"Ref":"${functionId}"`));
    expect(logGroup).toBeDefined();
    expect(logGroup![1].Properties.RetentionInDays).toBe(14);
    expect(logGroup![1].Properties.LogGroupName).toEqual({ 'Fn::Join': ['', ['/aws/lambda/', { Ref: functionId }]] });
    // One immutable version is published by the stack; the output and the grant
    // name that version's ARN, never the unqualified function or `$LATEST`.
    const versions = (Object.entries(template.Resources) as [string, any][])
      .filter(([, resource]) => resource.Type === 'AWS::Lambda::Version');
    expect(versions).toHaveLength(1);
    const [versionId, version] = versions[0];
    expect(version.Properties.FunctionName).toEqual({ Ref: functionId });
    expect(template.Outputs.E2eTestControlVersionArn).toEqual({ Value: { Ref: versionId } });
    expect(JSON.stringify(template.Outputs.E2eTestControlVersionArn)).not.toContain('$LATEST');
    expect(versionId).toMatch(/^E2eTestControlLambdaCurrentVersion[A-F0-9]{8}[a-f0-9]{32}$/);
  });

  it('publishes a new immutable version when the provisioning bundle changes', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'anywear-test-control-bundle-'));
    try {
      const first = path.join(directory, 'first.zip');
      const second = path.join(directory, 'second.zip');
      writeFileSync(first, 'first provisioning bundle');
      writeFileSync(second, 'second provisioning bundle');
      const synthesizeWithBundle = (bundle: string): Record<string, any> => {
        const app = new cdk.App();
        return Template.fromStack(new PlatformStack(app, 'AnyWearPlatformStack-beta', {
          stage: 'beta', env,
          artifactInputs: {
            ...artifactInputs,
            lambdas: { ...artifactInputs.lambdas, 'e2e-test-control': { path: bundle } },
          },
        })).toJSON();
      };
      const firstTemplate = synthesizeWithBundle(first);
      const secondTemplate = synthesizeWithBundle(second);
      const versionId = (template: Record<string, any>): string => {
        const versions = (Object.entries(template.Resources) as [string, any][])
          .filter(([, resource]) => resource.Type === 'AWS::Lambda::Version');
        expect(versions).toHaveLength(1);
        return versions[0][0];
      };
      expect(versionId(firstTemplate)).not.toBe(versionId(secondTemplate));
      for (const template of [firstTemplate, secondTemplate]) {
        expect(hasFunctionNamed(template, 'beta-anywear-e2e-test-control')).toBe(true);
        expect(template.Outputs.E2eTestControlVersionArn.Value)
          .toEqual({ Ref: versionId(template) });
      }
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('scopes the provisioning role to the database-secret read, VPC/log basics and read-only AdminGetUser', () => {
    const template = betaTemplate();
    const [, fn] = functionEntry(template);
    const roleId = fn.Properties.Role['Fn::GetAtt'][0];
    const role = template.Resources[roleId];
    expect(role.Properties.ManagedPolicyArns).toEqual(expect.arrayContaining([
      { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::aws:policy/service-role/AWSLambdaBasicExecutionRole']] },
      { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole']] },
    ]));
    const statements = roleStatements(template, roleId);
    const actions = [...new Set(statements.flatMap((statement) => [statement.Action].flat()))].sort();
    expect(actions).toEqual([
      'cognito-idp:AdminGetUser', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue',
    ]);
    expect(statements.every((statement) => statement.Effect === 'Allow')).toBe(true);
    expect(statements.every((statement) => !JSON.stringify(statement.Resource ?? '').includes('*'))).toBe(true);
    expect(JSON.stringify(statements)).not.toMatch(
      /s3:|cognito-idp:(?!AdminGetUser)|ListUsers|lambda:|execute-api|dynamodb|states:|sqs:|ssm:|logs:/,
    );
    const [userPoolId] = (Object.entries(template.Resources) as [string, any][])
      .find(([, resource]) => resource.Type === 'AWS::Cognito::UserPool')!;
    const cognito = statements.filter((statement) => [statement.Action].flat().includes('cognito-idp:AdminGetUser'));
    expect(cognito).toHaveLength(1);
    expect([cognito[0].Resource].flat()).toEqual([{ 'Fn::GetAtt': [userPoolId, 'Arn'] }]);
    // This provisioning function has no web address, resource policy or new store.
    for (const type of ['AWS::Lambda::Url', 'AWS::ApiGateway::RestApi', 'AWS::DynamoDB::Table']) {
      expect((Object.values(template.Resources) as any[]).some((resource) => resource.Type === type)).toBe(false);
    }
    const [functionId] = functionEntry(template);
    expect((Object.values(template.Resources) as any[])
      .filter((resource) => resource.Type === 'AWS::Lambda::Permission')
      .some((resource) => JSON.stringify(resource.Properties.FunctionName).includes(functionId))).toBe(false);
  });

  it('lets the E2E qualification role read the Platform output and invoke only the published version', () => {
    const template = betaTemplate();
    const versions = (Object.entries(template.Resources) as [string, any][])
      .filter(([, resource]) => resource.Type === 'AWS::Lambda::Version');
    expect(versions).toHaveLength(1);
    const [versionId] = versions[0];
    const statements = (Object.values(template.Resources) as any[])
      .filter((resource) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type))
      .filter((policy) => (policy.Properties.Roles ?? []).some((role: any) => role === 'beta-e2e-qualification-role'))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const describe = statements.filter((statement) => [statement.Action].flat().includes('cloudformation:DescribeStacks'));
    expect(describe).toHaveLength(1);
    expect([describe[0].Resource].flat().map(renderArn).sort()).toEqual([
      'arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearPlatformStack-beta/*',
      'arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearRuntimeStack-beta/*',
    ]);
    const invoke = statements.filter((statement) => [statement.Action].flat().includes('lambda:InvokeFunction'));
    expect(invoke).toHaveLength(1);
    expect([invoke[0].Action].flat()).toEqual(['lambda:InvokeFunction']);
    expect(invoke[0].Resource).toEqual({ Ref: versionId });
    expect(JSON.stringify(invoke[0])).not.toContain('$LATEST');
    expect(JSON.stringify(invoke[0].Resource)).not.toContain('*');
    // Only the E2E qualification principal may invoke the provisioning function,
    // and no other Lambda action rides on the grant.
    const invokers = (Object.values(template.Resources) as any[])
      .filter((resource) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type)
        && JSON.stringify(resource.Properties.PolicyDocument).includes('lambda:InvokeFunction'))
      .flatMap((resource) => [resource.Properties.Roles].flat()
        .map((role: any) => typeof role === 'string' ? role : template.Resources[role.Ref]?.Properties?.RoleName));
    expect([...new Set(invokers)]).toEqual(['beta-e2e-qualification-role']);
    const actions = [...new Set(statements.flatMap((statement) => [statement.Action].flat()))];
    expect(actions).toEqual(expect.arrayContaining([
      'cognito-idp:AdminCreateUser', 'cognito-idp:AdminDeleteUser', 'cognito-idp:AdminGetUser',
      's3:GetObject', 'cloudtrail:LookupEvents', 'ecs:StopTask',
    ]));
    // No broad Lambda administration or invoke family is added anywhere.
    expect(JSON.stringify(template)).not.toMatch(/lambda:(?:Invoke\*|InvokeFunctionUrl|UpdateFunctionCode|CreateFunction|DeleteFunction|\*)/);
  });

  it('creates no provisioning function, version or machine-auth secret outside the reviewed Beta shape', () => {
    for (const stage of ['dev', 'prod']) {
      const template = synthesizePlatform(stage);
      expect(hasFunctionNamed(template, 'beta-anywear-e2e-test-control')).toBe(false);
      expect(template.Outputs.E2eTestControlVersionArn).toBeUndefined();
      expect((Object.values(template.Resources) as any[])
        .some((resource) => resource.Type === 'AWS::Lambda::Version')).toBe(false);
      expect(JSON.stringify(template)).not.toContain('e2e-test-control');
    }
    for (const stage of ['dev', 'beta', 'prod']) {
      const template = synthesizePlatform(stage);
      expect(JSON.stringify(template)).not.toContain('cleanup_machine_auth');
      expect(JSON.stringify(template)).not.toContain('CLEANUP_MACHINE_AUTH_SECRET');
      expect(JSON.stringify(template)).not.toContain('CleanupMachineAuthSecret');
    }
  });
});

describe('Disposable Beta Egress stack', () => {
  function synthesizeEgress(): Record<string, any> {
    const app = new cdk.App();
    return Template.fromStack(new EgressStack(app, 'AnyWearEgressStack-beta', {
      env: { account: '650880818323', region: 'ap-east-1' },
    })).toJSON();
  }

  it('adds only default routes, NAT/EIP and the S3 gateway endpoint into Base-owned route tables', () => {
    const template = synthesizeEgress();
    const resources = Object.values(template.Resources) as any[];
    const ofType = (type: string) => resources.filter((resource) => resource.Type === type);

    expect(ofType('AWS::EC2::NatGateway')).toHaveLength(1);
    expect(ofType('AWS::EC2::EIP')).toHaveLength(1);
    // Issue #166 new-EIP experiment: the logical IDs changed so CloudFormation
    // replaces the EIP/allocation and NAT and points the routes at the new NAT.
    expect(template.Resources.NatEipNext).toBeDefined();
    expect(template.Resources.NatGatewayNext).toBeDefined();
    expect(template.Resources.NatEip).toBeUndefined();
    expect(template.Resources.NatGateway).toBeUndefined();
    // The stack owns the EIP and releases it with the stack: no deletion or
    // replacement policy keeps an idle allocation behind a stop.
    expect(template.Resources.NatEipNext.DeletionPolicy).toBeUndefined();
    expect(template.Resources.NatEipNext.UpdateReplacePolicy).toBeUndefined();
    expect(template.Resources.NatGatewayNext.Properties.AllocationId)
      .toEqual({ 'Fn::GetAtt': ['NatEipNext', 'AllocationId'] });
    expect(template.Resources.NatEipNext.Properties.Tags).toEqual([
      { Key: 'Name', Value: 'beta-anywear-egress-nat' },
    ]);
    expect(template.Resources.NatGatewayNext.Properties.Tags).toEqual([
      { Key: 'Name', Value: 'beta-anywear-egress-nat' },
    ]);
    // AWS allows one association per subnet and Base owns it: Egress creates no
    // route table and no association, only routes in the imported Base tables.
    expect(ofType('AWS::EC2::RouteTable')).toHaveLength(0);
    expect(ofType('AWS::EC2::SubnetRouteTableAssociation')).toHaveLength(0);
    const routes = ofType('AWS::EC2::Route');
    expect(routes).toHaveLength(2);
    expect(routes.map((route) => route.Properties.RouteTableId)).toEqual(
      BASE_EXPORTS.privateRouteTableIds.map((name) => ({ 'Fn::ImportValue': name })));
    expect(routes.every((route) => route.Properties.DestinationCidrBlock === '0.0.0.0/0'
      && route.Properties.NatGatewayId !== undefined)).toBe(true);
    expect(routes.map((route) => route.Properties.NatGatewayId))
      .toEqual([{ Ref: 'NatGatewayNext' }, { Ref: 'NatGatewayNext' }]);
    const endpoint = ofType('AWS::EC2::VPCEndpoint');
    expect(endpoint).toHaveLength(1);
    expect(String(endpoint[0].Properties.ServiceName)).toContain('s3');
    expect(endpoint[0].Properties.VpcId).toEqual({ 'Fn::ImportValue': BASE_EXPORTS.vpcId });
    expect(endpoint[0].Properties.RouteTableIds).toEqual(
      BASE_EXPORTS.privateRouteTableIds.map((name) => ({ 'Fn::ImportValue': name })));
    expect(ofType('AWS::EC2::NatGateway')[0].Properties.SubnetId)
      .toEqual({ 'Fn::ImportValue': BASE_EXPORTS.natSubnetId });
    // The Egress stack owns no Base or Runtime resource: no subnet, VPC, Aurora,
    // Cognito, bucket, ECR, SSM parameter or distribution is recreated here.
    for (const type of ['AWS::EC2::VPC', 'AWS::EC2::Subnet', 'AWS::RDS::DBCluster', 'AWS::S3::Bucket',
      'AWS::Cognito::UserPool', 'AWS::ECR::Repository', 'AWS::SSM::Parameter', 'AWS::CloudFront::Distribution']) {
      expect(ofType(type)).toHaveLength(0);
    }
    // No stage-contract parameter is added for the route tables: the only
    // parameter is CDK's own bootstrap-version read.
    expect((Object.values(template.Parameters) as any[]).map((parameter) => parameter.Default))
      .toEqual(['/cdk-bootstrap/hnb659fds/version']);
    expect(Object.keys(template.Outputs).sort()).toEqual([
      'EgressNatEipAllocationId', 'EgressNatGatewayId', 'EgressPrivateRouteTableIds',
    ]);
    expect(template.Outputs.EgressNatGatewayId.Value).toEqual({ Ref: 'NatGatewayNext' });
    expect(template.Outputs.EgressNatEipAllocationId.Value)
      .toEqual({ 'Fn::GetAtt': ['NatEipNext', 'AllocationId'] });
  });

  it('synthesizes from the egress-only app scope without Service artifacts', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'anywear-egress-scope-'));
    try {
      execFileSync(process.execPath, [path.join(root, 'bin', 'infra.js')], {
        cwd: root, stdio: 'pipe', timeout: 120_000,
        env: { ...process.env, CDK_CONTEXT_JSON: JSON.stringify({ deployScope: 'egress',
          ecrImageRetention: 'true' }), CDK_OUTDIR: directory,
          CDK_DEFAULT_ACCOUNT: '650880818323', CDK_DEFAULT_REGION: 'ap-east-1', BILLING_REGION: 'us-east-1' },
      });
      const files = readdirSync(directory).filter((file) => file.endsWith('.template.json')).sort();
      expect(files).toEqual(['AnyWearEgressStack-beta.template.json', 'AnyWearFoundationStack.template.json']);
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 180_000);
});

// Issue #166 M4: the Base deploy resolves its API origin under
// `beta-infra-runtime-role` before it applies the new Base policy. The live
// runtime-role read policy is the Base stack's DedicatedPolicy and covers
// Foundation/Platform/Workload, not the renamed Runtime stack; the Runtime grant
// inside the new Base template is applied by the very update that needs the
// pre-read. This test uses the real synthesized Foundation + Base policies (no
// IAM mock) and proves the effective union authorizes the M4 reads: Runtime is
// permanent (absence is a ValidationError that still needs authorization) and
// Workload is the transitional pre-MOVE read.
describe('Issue #166 runtime-role CloudFormation read surface', () => {
  const roleName = 'beta-infra-runtime-role';
  const render = (value: any): string => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(render).join(',');
    if (value?.['Fn::Join']) {
      const [separator, parts] = value['Fn::Join'];
      return parts.map((part: any) => (part?.Ref === 'AWS::Partition' ? 'aws' : part)).join(separator);
    }
    return JSON.stringify(value);
  };
  const runtimeArn = 'arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearRuntimeStack-beta/*';
  const workloadArn = 'arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearWorkloadStack-beta/*';

  function synthesis(): { foundation: any; base: any } {
    const env = { account: '650880818323', region: 'ap-east-1' };
    const foundationApp = new cdk.App();
    const foundation = Template.fromStack(new FoundationStack(foundationApp, 'AnyWearFoundationStack', {
      env,
    })).toJSON();
    const baseApp = new cdk.App();
    const base = Template.fromStack(new PlatformStack(baseApp, 'AnyWearPlatformStack-beta', {
      stage: 'beta', env, artifactInputs,
    })).toJSON();
    return { foundation, base };
  }
  const policiesForRuntime = (template: any, roleId?: string): any[] => (Object.values(template.Resources) as any[])
    .filter((resource) => resource.Type === 'AWS::IAM::Policy'
      && resource.Properties.Roles?.some((role: any) => (roleId ? role.Ref === roleId : role === roleName)));

  it('grants only the runtime principal read access to the disposable Egress stack', () => {
    const { base } = synthesis();
    const egressArn = 'arn:aws:cloudformation:ap-east-1:650880818323:stack/AnyWearEgressStack-beta/*';
    const policiesFor = (template: any, name: string): any[] => (Object.values(template.Resources) as any[])
      .filter((resource) => resource.Type === 'AWS::IAM::Policy'
        && resource.Properties.Roles?.includes(name));
    const grantsFor = (template: any, name: string): any[] => policiesFor(template, name)
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const egressGrants = (name: string) => grantsFor(base, name)
      .filter((statement: any) => [statement.Resource].flat().map(render).includes(egressArn));
    const runtimeGrants = egressGrants('beta-infra-runtime-role');
    expect(runtimeGrants).toHaveLength(1);
    expect([runtimeGrants[0].Action].flat().sort())
      .toEqual(['cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources']);
    expect([runtimeGrants[0].Resource].flat().map(render)).toEqual([egressArn]);
    // No other dedicated principal reads the Egress stack.
    for (const name of ['beta-infra-deploy-role', 'beta-client-publish-role', 'beta-service-data-role',
      'beta-e2e-qualification-role']) {
      expect(egressGrants(name)).toHaveLength(0);
    }
  });

  it('authorizes DescribeStacks and GetTemplate on Runtime and Workload before the Base update', () => {
    const { foundation, base } = synthesis();
    const roleId = Object.entries(foundation.Resources).find(([, resource]: [string, any]) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === roleName))![0];
    const foundationRuntime = policiesForRuntime(foundation, roleId);
    const baseRuntime = policiesForRuntime(base);
    // The Foundation-owned grant exists exactly once, with exactly the two reads
    // and exactly the Runtime + transitional Workload stack ARNs.
    expect(foundationRuntime.length).toBeGreaterThanOrEqual(1);
    const foundationStatements = foundationRuntime.flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const stackReads = foundationStatements.filter((statement: any) => [statement.Action].flat()
      .includes('cloudformation:DescribeStacks'));
    expect(stackReads).toHaveLength(1);
    expect([stackReads[0].Action].flat().sort())
      .toEqual(['cloudformation:DescribeStacks', 'cloudformation:GetTemplate']);
    expect([stackReads[0].Resource].flat().map(render).sort()).toEqual([runtimeArn, workloadArn].sort());
    // The Base stack's own runtime-role policy covers Runtime (after M4) and no
    // longer Workload; the Foundation grant is what bridges the pre-read.
    const baseStackResources = new Set(baseRuntime
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((statement: any) => [statement.Action].flat().some((action: string) => (
        ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'].includes(action))))
      .flatMap((statement: any) => [statement.Resource].flat().map(render)));
    expect(baseStackResources).toContain(runtimeArn);
    expect(baseStackResources).not.toContain(workloadArn);
    // The effective union is the M4 precondition: both reads are authorized on
    // Runtime (Base) and on Workload (Foundation, transitional).
    const effective = [...foundationStatements, ...baseRuntime
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)]
      .filter((statement: any) => [statement.Action].flat()
        .some((action: string) => ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'].includes(action)))
      .flatMap((statement: any) => [statement.Resource].flat().map(render));
    expect(effective).toEqual(expect.arrayContaining([runtimeArn, workloadArn]));
    // The grant is inline and read-only: no managed policy and no write.
    const role = (Object.values(foundation.Resources) as any[]).find((resource) => (
      resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName === roleName));
    expect(role.Properties.ManagedPolicyArns).toBeUndefined();
    for (const action of ['cloudformation:UpdateStack', 'cloudformation:DeleteStack', 'cloudformation:CreateStack']) {
      expect(effective).not.toContain(action);
    }
  });
});

// Issue #415: the agent stack's deployed alarms must mean what the three-signal
// bake means. The running-not-desired alarm in particular compares a desired-minus-
// running gap of 0 or 1, so the contract's 120 seconds is encoded as two
// consecutive 60-second periods above zero — not as a threshold of 120 next to a
// 0/1 signal, which could never fire.
// Issue #415: `deploy-agent` settles and bakes `beta-anywear-agent` under
// `beta-infra-runtime-role`. Only that role gains `ecs:DescribeServices` on the
// agent service; the deploy, data and E2E roles keep the two Service names from
// the shared `describeRuntime`.
describe('Issue #415 runtime-role agent service read surface', () => {
  const runtimeRole = 'beta-infra-runtime-role';
  const serviceArn = (name: string) => `arn:aws:ecs:ap-east-1:650880818323:service/beta-anywear/${name}`;
  // The synthesized `arn()` is an `Fn::Join`; render it the way the deployed
  // template resolves the partition/region/account refs.
  const render = (value: any): string => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(render).join(',');
    if (value?.['Fn::Join']) {
      const [separator, parts] = value['Fn::Join'];
      return parts.map((part: any) => {
        if (part?.Ref === 'AWS::Partition') return 'aws';
        if (part?.Ref === 'AWS::Region') return 'ap-east-1';
        if (part?.Ref === 'AWS::AccountId') return '650880818323';
        return part;
      }).join(separator);
    }
    return JSON.stringify(value);
  };
  const grantsFor = (template: any, name: string): any[] => (Object.values(template.Resources) as any[])
    .filter((resource) => resource.Type === 'AWS::IAM::Policy' && resource.Properties.Roles?.includes(name))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const servicesFor = (template: any, name: string): string[] => grantsFor(template, name)
    .filter((statement) => [statement.Action].flat().includes('ecs:DescribeServices'))
    .flatMap((statement) => [statement.Resource].flat().map(render));

  it('grants the runtime role the agent service and keeps it off the other roles', () => {
    const template = synthesizePlatform('beta');
    expect(servicesFor(template, runtimeRole).sort())
      .toEqual([serviceArn('beta-anywear-agent'), serviceArn('beta-anywear-api'), serviceArn('beta-anywear-worker')]);
    for (const role of ['beta-infra-deploy-role', 'beta-service-data-role', 'beta-e2e-qualification-role']) {
      expect(servicesFor(template, role).sort())
        .toEqual([serviceArn('beta-anywear-api'), serviceArn('beta-anywear-worker')]);
      expect(servicesFor(template, role)).not.toContain(serviceArn('beta-anywear-agent'));
    }
  });
});

// Issue #418: the gate's recovery scene stops the agent task while a live run
// still owns it and then asserts the recovery scan reclaimed that run with no
// second effect, so `beta-e2e-qualification-role` needs exactly one
// `ecs:StopTask` on the Beta cluster's tasks. The statement reuses the task ARN
// and cluster condition `describeRuntime(e2e)` already reads. Removing it,
// dropping or rewording the cluster condition, or widening the resource fails
// here, and no other dedicated principal may carry the stop.
describe('Issue #418 E2E gate task-stop surface', () => {
  const e2eRole = 'beta-e2e-qualification-role';
  const taskArn = 'arn:aws:ecs:ap-east-1:650880818323:task/beta-anywear/*';
  const clusterArn = 'arn:aws:ecs:ap-east-1:650880818323:cluster/beta-anywear';
  // The synthesized ARNs are `Fn::Join`s over partition/region/account refs;
  // render them the way the deployed template resolves those refs.
  const render = (value: any): any => {
    if (Array.isArray(value)) return value.map(render);
    if (value && typeof value === 'object') {
      if (value.Ref === 'AWS::Partition') return 'aws';
      if (value.Ref === 'AWS::Region') return 'ap-east-1';
      if (value.Ref === 'AWS::AccountId') return '650880818323';
      if (value['Fn::Join']) {
        const [separator, parts] = value['Fn::Join'];
        return parts.map(render).join(separator);
      }
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, render(entry)]));
    }
    return value;
  };
  const policiesFor = (template: any): any[] => (Object.values(template.Resources) as any[])
    .filter((resource) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy'].includes(resource.Type)
      && Array.isArray(resource.Properties?.PolicyDocument?.Statement));
  const grantsFor = (template: any, name: string): any[] => policiesFor(template)
    .filter((policy) => policy.Properties.Roles?.includes(name))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const stopGrants = (template: any, name: string): any[] => grantsFor(template, name)
    .filter((statement) => [statement.Action].flat().includes('ecs:StopTask'));

  it('grants the gate principal one cluster-bound stop on the Beta cluster tasks', () => {
    const template = synthesizePlatform('beta');
    const stops = stopGrants(template, e2eRole);
    expect(stops).toHaveLength(1);
    const [stop] = stops;
    expect(stop.Effect).toBe('Allow');
    // Exactly the one action: no describe, run, register or update rides on this
    // statement, so the grant cannot widen into a task-launch or service surface.
    expect([stop.Action].flat()).toEqual(['ecs:StopTask']);
    expect(Object.keys(stop).sort()).toEqual(['Action', 'Condition', 'Effect', 'Resource']);
    // The resource is the cluster's whole task family — ECS task ARNs carry no
    // service segment — and never `*`, a service, or a task definition.
    expect(render([stop.Resource].flat())).toEqual([taskArn]);
    // The cluster condition is the bound: it names Beta's one cluster, which is
    // also the `ecs:cluster` context the authorization preflight simulates.
    const clusters = (Object.entries(template.Resources) as [string, any][])
      .filter(([, resource]) => resource.Type === 'AWS::ECS::Cluster');
    expect(clusters).toHaveLength(1);
    const [clusterId, cluster] = clusters[0];
    expect(cluster.Properties.ClusterName).toBe('beta-anywear');
    expect(`arn:aws:ecs:ap-east-1:650880818323:cluster/${cluster.Properties.ClusterName}`).toBe(clusterArn);
    expect(render(stop.Condition)).toEqual({ ArnEquals: { 'ecs:cluster': { 'Fn::GetAtt': [clusterId, 'Arn'] } } });
  });

  it('keeps the task stop on the reviewed Beta principals only', () => {
    const template = synthesizePlatform('beta');
    // Resolve every policy holder to its role name, so a new statement on any
    // role — not only a renamed one — is visible here. The one pre-existing Beta
    // task stop in this template is the Foundation-era pipeline role's drill; the
    // cleanup operation's state machine stop lives in the Runtime stack and is
    // neither widened nor removed by #418.
    const stoppingRoles = policiesFor(template)
      .filter((policy) => policy.Properties.PolicyDocument.Statement
        .some((statement: any) => [statement.Action].flat().includes('ecs:StopTask')))
      .flatMap((policy) => [policy.Properties.Roles].flat().map((role: any) => (
        typeof role === 'string' ? role : template.Resources[role.Ref]?.Properties?.RoleName)))
      .sort();
    expect(stoppingRoles).toEqual(['beta-e2e-qualification-role', 'beta-github-actions-pipeline-role']);
    for (const name of ['beta-infra-deploy-role', 'beta-infra-runtime-role', 'beta-service-data-role',
      'beta-client-publish-role']) {
      expect(stopGrants(template, name)).toHaveLength(0);
    }
    // The narrowed E2E surface from #358 keeps its other ECS actions: the new
    // statement adds the stop without touching the describe/list/one-shot grants.
    const e2eEcs = grantsFor(template, e2eRole)
      .flatMap((statement) => [statement.Action].flat())
      .filter((action) => action.startsWith('ecs:'));
    expect(new Set(e2eEcs)).toEqual(new Set(['ecs:DescribeServices', 'ecs:DescribeTasks', 'ecs:ListTasks',
      'ecs:DescribeTaskDefinition', 'ecs:StopTask', 'ecs:RegisterTaskDefinition', 'ecs:TagResource',
      'ecs:RunTask', 'ecs:DeregisterTaskDefinition']));
  });
});

describe('Agent Runtime stack (Issue #415)', () => {
  function synthesizeAgent(): Record<string, any> {
    const app = new cdk.App();
    const stack = new AgentRuntimeStack(app, 'AnyWearAgentRuntimeStack-beta', {
      stage: 'beta', env: { account: '650880818323', region: 'ap-east-1' },
    });
    return Template.fromStack(stack).toJSON();
  }

  // Issue #436 rewind: the deployment synthesizes through `bin/infra.ts` with
  // `cdk.json`'s context, and that context carries the feature flags the plain
  // `synthesizeAgent()` above does not: `@aws-cdk/aws-iam:minimizePolicies` merges
  // the two task-role secret grants into one statement holding both resources, and
  // `@aws-cdk/core:enablePartitionLiterals` writes the model ARN as a literal
  // instead of an `Fn::Join` over `AWS::Partition`. A test that synthesized without
  // the app's flags therefore disagreed with the deployed template; this helper is
  // the app's own shape.
  function synthesizeAgentLikeApp(): Record<string, any> {
    const app = new cdk.App({ context: cdkConfig.context });
    const stack = new AgentRuntimeStack(app, 'AnyWearAgentRuntimeStack-beta', {
      stage: 'beta', env: { account: '650880818323', region: 'ap-east-1' },
    });
    return Template.fromStack(stack).toJSON();
  }

  it('encodes the contract bake tolerances in its three alarms', () => {
    const resources = Object.values(synthesizeAgent().Resources) as any[];
    const alarms = resources.filter((resource) => resource.Type === 'AWS::CloudWatch::Alarm');
    expect(alarms.map((alarm) => alarm.Properties.AlarmName).sort()).toEqual([
      'beta-anywear-agent-5xx',
      'beta-anywear-agent-p95-latency',
      'beta-anywear-agent-running-not-desired',
    ]);
    const byName = (name: string) => alarms.find((alarm) => alarm.Properties.AlarmName === name);
    const running = byName('beta-anywear-agent-running-not-desired');
    // The contract's 120 seconds: two consecutive 60-second periods above a zero
    // threshold. A threshold of 120 against a 0/1 gap would never fire.
    expect(running.Properties.Threshold).toBe(0);
    expect(running.Properties.EvaluationPeriods).toBe(2);
    // A CloudFormation `MathExpression` alarm carries each input metric's period
    // inside `Metrics`; both are one minute, so two evaluation periods are the
    // contract's 120 seconds.
    const periods = (running.Properties.Metrics as any[])
      .filter((row) => row.MetricStat).map((row) => row.MetricStat.Period);
    expect(periods).toEqual([60, 60]);
    // Issue #415 run 48055796855: `MAX([desired - running, 0])` mixed a time
    // series with a scalar and CloudFormation refused to create the alarm. The
    // expression is a single time-series difference now; pin it so the template
    // cannot drift back to the rejected form.
    const expressions = (running.Properties.Metrics as any[])
      .filter((row) => typeof row.Expression === 'string').map((row) => row.Expression);
    expect(expressions).toEqual(['desired - running']);
    expect(JSON.stringify(running.Properties.Metrics)).not.toContain('MAX(');
    expect(running.Properties.Period).toBeUndefined();
    expect(running.Properties.ComparisonOperator).toBe('GreaterThanThreshold');
    expect(JSON.stringify(running.Properties.Metrics)).toContain('DesiredTaskCount');
    expect(JSON.stringify(running.Properties.Metrics)).toContain('RunningTaskCount');
    expect(byName('beta-anywear-agent-5xx').Properties.Threshold).toBe(0);
    expect(byName('beta-anywear-agent-p95-latency').Properties.Threshold).toBe(5);
    const logGroup = resources.find((resource) => resource.Type === 'AWS::Logs::LogGroup');
    expect(logGroup.Properties.LogGroupName).toBe('/anywear/beta/agent');
    expect(logGroup.Properties.RetentionInDays).toBe(14);
  });

  // Issue #415 `### Execution plan` step 9 and `### E`: the four identity values
  // are the whole deploy parameter surface, so a template that gains a fifth
  // required parameter would otherwise surface only at deploy time.
  it('declares exactly four required parameters and imports every other from SSM', () => {
    const parameters = Object.entries(synthesizeAgent().Parameters ?? {}) as Array<[string, any]>;
    const required = parameters.filter(([, parameter]) => parameter.Default === undefined)
      .map(([name]) => name).sort();
    expect(required).toEqual([
      'AgentCommitSha', 'AgentDatabaseSecretArn', 'AgentImageDigest', 'AgentTargetGroupArn',
    ]);
    const imported = parameters.filter(([, parameter]) => parameter.Default !== undefined);
    expect(imported.length).toBeGreaterThan(0);
    expect(imported.filter(([, parameter]) => !/^AWS::SSM::Parameter::Value</.test(parameter.Type)))
      .toEqual([]);
  });

  // Issue #436 acceptance 1: the model values the deployed image's
  // `readRuntimeConfig` reads are stage configuration, not release identity, so the
  // template carries them as environment entries — the API-key entry as the
  // secret's partial ARN — and no container `Secrets` injection. Issue #439
  // widened the exact list to thirteen with the two stage-base Cognito
  // identifiers, #440 widened it to fourteen with the Service base URL, and #500
  // widens it to fifteen with AGENT_VISION_MODEL_ID: the same kind of reviewed
  // diff.
  it('carries the exact reviewed environment name list, the five model values and no secrets', () => {
    const resources = Object.values(synthesizeAgent().Resources) as any[];
    const definition = resources.find((resource) => resource.Type === 'AWS::ECS::TaskDefinition');
    const [container] = definition.Properties.ContainerDefinitions;
    const environment = container.Environment as Array<{ Name: string; Value: any }>;
    // The seven entries the stack already had, the four AGENT_MODEL_* values,
    // #500's AGENT_VISION_MODEL_ID, #439's two Cognito identifiers and #440's
    // Service base URL.
    expect(environment.map((entry) => entry.Name).sort()).toEqual([
      'AGENT_COMMIT_SHA', 'AGENT_DB_SECRET_ARN', 'AGENT_MODEL_API_KEY_SECRET_ARN', 'AGENT_MODEL_BASE_URL',
      'AGENT_MODEL_ID', 'AGENT_MODEL_PROVIDER', 'AGENT_VISION_MODEL_ID', 'AWS_REGION', 'COGNITO_CLIENT_ID',
      'COGNITO_USER_POOL_ID', 'IMAGE_DIGEST', 'NODE_ENV', 'PORT', 'SERVICE_API_BASE_URL', 'STAGE',
    ]);
    const value = (name: string) => environment.find((entry) => entry.Name === name)?.Value;
    // The reviewed declaration, pinned here so a value change is a reviewed diff.
    expect(value('AGENT_MODEL_PROVIDER')).toBe('deepseek');
    expect(value('AGENT_MODEL_ID')).toBe('deepseek-flash');
    expect(value('AGENT_VISION_MODEL_ID')).toBe('deepseek-flash');
    expect(value('AGENT_MODEL_BASE_URL')).toBe('https://api.deepseek.com');
    expect(value('AGENT_MODEL_API_KEY_SECRET_ARN')).toBe(
      'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key');
    // Only the reference reaches the task: no `Secrets` block injects a value, and
    // the model entry is a name-derived partial ARN — no six-character suffix, so
    // no operator-supplied complete ARN could have been pasted in.
    expect(container.Secrets).toBeUndefined();
    expect(String(value('AGENT_MODEL_API_KEY_SECRET_ARN'))).not.toMatch(/-[A-Za-z0-9]{6}$/);
  });

  // Issue #436 acceptance 2: exactly two secretsmanager grants on the task role —
  // the DSN container and the model reference — with no third resource, no `kms:`
  // action and nothing naming the stage VLM credential. The grant count is the
  // criterion, not CDK's statement packing: the app's `minimizePolicies` flag puts
  // both grants in one statement with two resources, and this test synthesizes with
  // the app's own context and hands that template to the deploy read-back.
  it('carries exactly the DSN and model secret grants under the app packing and the read-back accepts it', () => {
    const template = synthesizeAgentLikeApp();
    const resources = Object.values(template.Resources) as any[];
    const modelArn = 'arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key-??????';
    // Render the synthesized `Fn::Join` the way the deployed template resolves it.
    const render = (value: any): string => {
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.map(render).join(',');
      if (value?.['Fn::Join']) {
        const [separator, parts] = value['Fn::Join'];
        return parts.map((part: any) => {
          if (part?.Ref === 'AWS::Partition') return 'aws';
          if (part?.Ref === 'AWS::Region') return 'ap-east-1';
          if (part?.Ref === 'AWS::AccountId') return '650880818323';
          if (part?.Ref) return `{Ref:${part.Ref}}`;
          return render(part);
        }).join(separator);
      }
      if (value?.Ref) return `{Ref:${value.Ref}}`;
      return JSON.stringify(value);
    };
    const definition = resources.find((resource) => resource.Type === 'AWS::ECS::TaskDefinition');
    // The task definition names the role it runs under; the role's grants are the
    // policies attached to that logical id.
    const roleId = definition.Properties.TaskRoleArn['Fn::GetAtt'][0];
    const role = template.Resources[roleId];
    expect(role.Type).toBe('AWS::IAM::Role');
    expect(role.Properties.RoleName).toBe('beta-anywear-agent-task');
    const statements = resources
      .filter((resource) => resource.Type === 'AWS::IAM::Policy')
      .filter((policy) => (policy.Properties.Roles ?? []).some((entry: any) => entry?.Ref === roleId))
      .flatMap((policy) => [policy.Properties.PolicyDocument.Statement].flat() as any[]);
    const secretStatements = statements.filter((statement) => [statement.Action].flat()
      .some((action: string) => typeof action === 'string' && action.startsWith('secretsmanager:')));
    // The app's packing: one statement holding both grants, with exactly the two
    // reviewed actions — a shape that must not be mistaken for a single grant.
    expect(secretStatements.length).toBe(1);
    expect([secretStatements[0].Action].flat().sort())
      .toEqual(['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue']);
    expect(secretStatements[0].Effect).toBe('Allow');
    // The grants are the criterion: one on the model reference, one on the DSN ref,
    // and nothing else.
    const grants = secretStatements.flatMap((statement: any) => [statement.Resource].flat().map(render));
    expect(grants.sort()).toEqual(['{Ref:AgentDatabaseSecretArn}', modelArn].sort());
    // The name-only import leaves the encryption key undefined, so no `kms:`
    // action and nothing naming the stage VLM credential appears on the role.
    for (const statement of statements) {
      for (const action of [statement.Action].flat()) expect(action).not.toMatch(/^kms:/);
    }
    expect(JSON.stringify({ role, statements })).not.toMatch(/kms:|vlm/i);
    // The same template the deployment submits passes the deploy read-back in full:
    // two grants across one statement.
    const expected = agentModelEnvironment(AGENT_MODEL_DECLARATION,
      { account: '650880818323', region: 'ap-east-1' });
    expect(assertAgentModelPolicy(template, expected)).toEqual({
      grants: 2, statements: 1, resource: modelArn,
    });
    // The unminimized synthesis — the shape a test without the app's flags sees —
    // proves the same two grants in two statements.
    expect(assertAgentModelPolicy(synthesizeAgent(), expected)).toEqual({
      grants: 2, statements: 2, resource: modelArn,
    });
  });

  // Issue #439 acceptance 1: the two Cognito identifiers the deployed image's
  // `createVerifier` reads are stage-base values, so each reaches the container as
  // a `Ref` to a defaulted `AWS::SSM::Parameter::Value<String>` whose `Default` is
  // the exact `/anywear/beta/cognito_*` path — never as a pasted literal, and never
  // through `Secrets`.
  it('imports the two agent Cognito identifiers from the published stage parameters', () => {
    const template = synthesizeAgent();
    const parameters = (template.Parameters ?? {}) as Record<string, any>;
    const container = (Object.values(template.Resources) as any[])
      .find((resource) => resource.Type === 'AWS::ECS::TaskDefinition').Properties.ContainerDefinitions[0];
    const environment = container.Environment as Array<{ Name: string; Value: any }>;

    for (const [name, path] of [
      ['COGNITO_USER_POOL_ID', '/anywear/beta/cognito_user_pool_id'],
      ['COGNITO_CLIENT_ID', '/anywear/beta/cognito_client_id'],
    ]) {
      // Exactly once: a second entry could shadow the first at task registration.
      const entries = environment.filter((entry) => entry.Name === name);
      expect(entries.length).toBe(1);
      // A `Ref` to a defaulted SSM import, so the value resolves at deploy time.
      const logicalId = entries[0].Value?.Ref;
      expect(typeof logicalId).toBe('string');
      expect(parameters[logicalId].Type).toBe('AWS::SSM::Parameter::Value<String>');
      expect(parameters[logicalId].Default).toBe(path);
    }

    // A pasted pool id or client id would appear here as a literal value.
    expect(JSON.stringify(environment)).not.toMatch(/ap-east-1_/);
    // The identifiers are not credentials: no `Secrets` block injects either.
    expect(container.Secrets).toBeUndefined();
  });

  // Issue #440 acceptance 1: the tools' Service address is stage configuration, so
  // the stack takes it from the published `/anywear/beta/api_base_url` as a
  // defaulted SSM import — the value resolves at deploy time to the API CloudFront
  // base — never as a pasted endpoint and never through `Secrets`.
  it('imports the Service base URL from the published stage parameter', () => {
    const template = synthesizeAgent();
    const parameters = (template.Parameters ?? {}) as Record<string, any>;
    const container = (Object.values(template.Resources) as any[])
      .find((resource) => resource.Type === 'AWS::ECS::TaskDefinition').Properties.ContainerDefinitions[0];
    const environment = container.Environment as Array<{ Name: string; Value: any }>;

    // Exactly once: a second entry could shadow the first at task registration.
    const entries = environment.filter((entry) => entry.Name === 'SERVICE_API_BASE_URL');
    expect(entries.length).toBe(1);
    // A `Ref` to a defaulted SSM import, so CloudFormation resolves the published
    // value at deploy and the sealed release needs no new parameter.
    const logicalId = entries[0].Value?.Ref;
    expect(typeof logicalId).toBe('string');
    expect(parameters[logicalId].Type).toBe('AWS::SSM::Parameter::Value<String>');
    expect(parameters[logicalId].Default).toBe('/anywear/beta/api_base_url');

    // A pasted endpoint would appear here as a literal; the published value is the
    // API CloudFront base and must stay out of the template.
    expect(JSON.stringify(environment)).not.toMatch(/cloudfront\.net/);
    // A URL is not a credential: no `Secrets` block injects it.
    expect(container.Secrets).toBeUndefined();
  });
});
