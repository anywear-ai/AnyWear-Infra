import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import type { RuntimePolicy } from './artifact-inputs';
import { imageDerivativesQueueNames } from './task-queues';

export interface AsyncRuntimeProps {
  stage: string;
  production: boolean;
  /**
   * Retain the ECR repository (and skip `emptyOnDelete`) for a stage whose
   * images are persistent state. Issue #166 sets this for Beta's Base stack.
   */
  retainState?: boolean;
  runtimePolicy: RuntimePolicy;
  ecrImageRetention?: boolean;
}

export class AsyncRuntime extends Construct {
  readonly repository: ecr.Repository;
  readonly vtoQueue: sqs.Queue;
  readonly vtoDeadLetterQueue: sqs.Queue;
  readonly autoTaggingQueue: sqs.Queue;
  readonly autoTaggingDeadLetterQueue: sqs.Queue;
  readonly imageDerivativesQueue: sqs.Queue;
  readonly imageDerivativesDeadLetterQueue: sqs.Queue;

  constructor(scope: Construct, id: string, props: AsyncRuntimeProps) {
    super(scope, id);

    const retain = props.production || props.retainState === true;
    const removalPolicy = retain ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;
    this.repository = new ecr.Repository(this, 'ServiceRepository', {
      repositoryName: `${props.stage}-anywear-service`,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.AES_256,
      removalPolicy,
      emptyOnDelete: !retain,
      // Explicitly activated only after reviewing the retention diff and
      // tagging every current/rollback digest. The operational guard caps
      // protected digests at 256, leaving at least 744 images of headroom.
      lifecycleRules: props.ecrImageRetention ? [
        { rulePriority: 1, tagStatus: ecr.TagStatus.TAGGED,
          tagPrefixList: ['protected-service-'], maxImageCount: 1000 },
        { rulePriority: 2, maxImageCount: props.production ? 100 : 30 },
      ] : [{ maxImageCount: props.production ? 100 : 30 }],
    });

    this.vtoDeadLetterQueue = this.createDeadLetterQueue('VtoDeadLetterQueue', `${props.stage}-anywear-vto-dlq`);
    this.autoTaggingDeadLetterQueue = this.createDeadLetterQueue(
      'AutoTaggingDeadLetterQueue',
      `${props.stage}-anywear-auto-tagging-dlq`,
    );
    // Issue #7: the image-derivatives family is a durable task like VTO and
    // auto-tagging, so it gets the same one-queue-one-DLQ pair. Its settings come
    // from the Service release's runtime policy, so the queue budget is the
    // Service's decision, not a CDK constant.
    const imageDerivativesNames = imageDerivativesQueueNames(props.stage);
    this.imageDerivativesDeadLetterQueue = this.createDeadLetterQueue(
      'ImageDerivativesDeadLetterQueue',
      imageDerivativesNames.deadLetterQueue,
    );
    this.vtoQueue = this.createTaskQueue(
      'VtoQueue',
      `${props.stage}-anywear-vto`,
      props.runtimePolicy.vto,
      this.vtoDeadLetterQueue,
    );
    this.autoTaggingQueue = this.createTaskQueue(
      'AutoTaggingQueue',
      `${props.stage}-anywear-auto-tagging`,
      props.runtimePolicy['auto-tagging'],
      this.autoTaggingDeadLetterQueue,
    );
    this.imageDerivativesQueue = this.createTaskQueue(
      'ImageDerivativesQueue',
      imageDerivativesNames.queue,
      props.runtimePolicy['image-derivatives'],
      this.imageDerivativesDeadLetterQueue,
    );
  }

  private createDeadLetterQueue(id: string, queueName: string): sqs.Queue {
    return new sqs.Queue(this, id, {
      queueName,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });
  }

  private createTaskQueue(
    id: string,
    queueName: string,
    policy: { queueVisibilitySeconds: number; maxReceives: number },
    deadLetterQueue: sqs.Queue,
  ): sqs.Queue {
    return new sqs.Queue(this, id, {
      queueName,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
      receiveMessageWaitTime: cdk.Duration.seconds(20),
      visibilityTimeout: cdk.Duration.seconds(policy.queueVisibilitySeconds),
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: policy.maxReceives },
    });
  }
}
