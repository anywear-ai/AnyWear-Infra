/**
 * The third durable task family's queue names (issue #7).
 *
 * `AsyncRuntime` creates the queue and its dead-letter queue in the Platform
 * stack; the Runtime stack resolves the same two names because its worker task
 * role needs both grants, the container needs the queue URL and the two worker
 * alarms read the queue and dead-letter metrics. The VTO and auto-tagging
 * families travel through the reviewed 36-name stage contract; this family does
 * not extend that surface, so the single reviewed naming convention lives here
 * and both stacks derive from it instead of carrying two copied literals.
 */
export interface ImageDerivativesQueueNames {
  readonly queue: string;
  readonly deadLetterQueue: string;
}

export function imageDerivativesQueueNames(stage: string): ImageDerivativesQueueNames {
  return {
    queue: `${stage}-anywear-image-derivatives`,
    deadLetterQueue: `${stage}-anywear-image-derivatives-dlq`,
  };
}
