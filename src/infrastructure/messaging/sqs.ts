import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  QueueDoesNotExist,
  SQSClient,
} from "@aws-sdk/client-sqs";
import type { AppConfig } from "../../config";

export interface QueueUrls {
  wager: string;
  dlq: string;
  events: string;
}

export function createSqsClient(config: AppConfig): SQSClient {
  return new SQSClient({
    region: config.AWS_REGION,
    endpoint: config.AWS_ENDPOINT_URL,
    credentials: { accessKeyId: config.AWS_ACCESS_KEY_ID, secretAccessKey: config.AWS_SECRET_ACCESS_KEY },
    maxAttempts: 3,
  });
}

async function queueUrl(sqs: SQSClient, name: string): Promise<string | undefined> {
  try {
    const res = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
    return res.QueueUrl;
  } catch (error) {
    if (error instanceof QueueDoesNotExist || (error as { name?: string }).name === "AWS.SimpleQueueService.NonExistentQueue") {
      return undefined;
    }
    throw error;
  }
}

async function ensureQueue(sqs: SQSClient, name: string, attributes: Record<string, string>): Promise<string> {
  const existing = await queueUrl(sqs, name);
  if (existing) return existing;
  const res = await sqs.send(new CreateQueueCommand({ QueueName: name, Attributes: { FifoQueue: "true", ...attributes } }));
  if (!res.QueueUrl) throw new Error(`could not create queue ${name}`);
  return res.QueueUrl;
}

/**
 * Resolves (and, when allowed, creates) the three FIFO queues:
 *   wager-transactions.fifo      input, MessageGroupId = walletId
 *   wager-transactions-dlq.fifo  dead letters (redrive target)
 *   wagering-events.fifo         integration events published from the outbox
 *
 * The broker's redrive policy (maxReceiveCount) sits a few deliveries above
 * the consumer's own limit, as a backstop for messages that crash the process
 * before the consumer can decide anything.
 */
export async function resolveQueues(sqs: SQSClient, config: AppConfig): Promise<QueueUrls> {
  if (!config.SQS_AUTO_CREATE_QUEUES) {
    const [wager, dlq, events] = await Promise.all([
      queueUrl(sqs, config.SQS_WAGER_QUEUE),
      queueUrl(sqs, config.SQS_WAGER_DLQ),
      queueUrl(sqs, config.SQS_EVENTS_QUEUE),
    ]);
    if (!wager || !dlq || !events) throw new Error("SQS queues are missing (SQS_AUTO_CREATE_QUEUES=false)");
    return { wager, dlq, events };
  }
  const dlq = await ensureQueue(sqs, config.SQS_WAGER_DLQ, { MessageRetentionPeriod: "1209600" });
  const attrs = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlq, AttributeNames: ["QueueArn"] }));
  const dlqArn = attrs.Attributes?.QueueArn;
  if (!dlqArn) throw new Error("DLQ has no ARN");
  const wager = await ensureQueue(sqs, config.SQS_WAGER_QUEUE, {
    VisibilityTimeout: String(config.SQS_VISIBILITY_TIMEOUT_SECONDS),
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: String(config.SQS_MAX_ATTEMPTS + 3) }),
  });
  const events = await ensureQueue(sqs, config.SQS_EVENTS_QUEUE, {});
  return { wager, dlq, events };
}
