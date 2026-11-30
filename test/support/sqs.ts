import {
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  Message,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { loadConfig } from "../../src/config";
import { QueueUrls, resolveQueues } from "../../src/infrastructure/messaging/sqs";
import { TEST_ENV } from "./env";

export function testSqsClient(): SQSClient {
  return new SQSClient({
    region: TEST_ENV.awsRegion,
    endpoint: TEST_ENV.awsEndpoint,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
}

export interface IsolatedQueues {
  names: { wager: string; dlq: string; events: string };
  urls: QueueUrls;
  /** Env vars pointing a spawned instance at these queues. */
  env: Record<string, string>;
}

/** Per-test queues so tests never see each other's messages. */
export async function createIsolatedQueues(sqs: SQSClient, label: string, maxAttempts = 3, visibility = 5): Promise<IsolatedQueues> {
  const prefix = `t${Date.now().toString(36)}-${label}`.slice(0, 40);
  const names = {
    wager: `${prefix}-wager-transactions.fifo`,
    dlq: `${prefix}-wager-transactions-dlq.fifo`,
    events: `${prefix}-wagering-events.fifo`,
  };
  const env = {
    SQS_WAGER_QUEUE: names.wager,
    SQS_WAGER_DLQ: names.dlq,
    SQS_EVENTS_QUEUE: names.events,
    SQS_MAX_ATTEMPTS: String(maxAttempts),
    SQS_VISIBILITY_TIMEOUT_SECONDS: String(visibility),
  };
  const config = loadConfig({ ...process.env, ...env, AWS_ENDPOINT_URL: TEST_ENV.awsEndpoint });
  const urls = await resolveQueues(sqs, config);
  return { names, urls, env };
}

export async function deleteQueues(sqs: SQSClient, queues: IsolatedQueues): Promise<void> {
  await Promise.allSettled(Object.values(queues.urls).map((QueueUrl) => sqs.send(new DeleteQueueCommand({ QueueUrl }))));
}

export async function purge(sqs: SQSClient, url: string): Promise<void> {
  await sqs.send(new PurgeQueueCommand({ QueueUrl: url }));
}

export interface WagerMessageInput {
  messageId: string;
  walletId: string;
  data: Record<string, unknown>;
  /** Defaults to messageId; override to send the same message twice through FIFO dedup. */
  deduplicationId?: string;
  groupId?: string;
  /** Optional producer request id (the consumer falls back to messageId). */
  requestId?: string;
}

export async function sendWagerMessage(sqs: SQSClient, queueUrl: string, input: WagerMessageInput): Promise<void> {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageGroupId: input.groupId ?? input.walletId,
      MessageDeduplicationId: input.deduplicationId ?? input.messageId,
      MessageBody: JSON.stringify({
        messageId: input.messageId,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        data: input.data,
      }),
    }),
  );
}

export async function sendRaw(sqs: SQSClient, queueUrl: string, body: string, groupId: string, dedupId: string): Promise<void> {
  await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body, MessageGroupId: groupId, MessageDeduplicationId: dedupId }));
}

export async function approximateCounts(sqs: SQSClient, url: string): Promise<{ visible: number; inFlight: number }> {
  const res = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
    }),
  );
  return {
    visible: Number(res.Attributes?.ApproximateNumberOfMessages ?? 0),
    inFlight: Number(res.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
  };
}

/** Receives (and deletes) everything currently in a queue. */
export async function drain(sqs: SQSClient, url: string, emptyRounds = 2): Promise<Message[]> {
  const all: Message[] = [];
  let empty = 0;
  while (empty < emptyRounds) {
    const res = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: url,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        MessageAttributeNames: ["All"],
        MessageSystemAttributeNames: ["All"],
      }),
    );
    const batch = res.Messages ?? [];
    if (batch.length === 0) {
      empty += 1;
      continue;
    }
    empty = 0;
    all.push(...batch);
    const { DeleteMessageBatchCommand } = await import("@aws-sdk/client-sqs");
    await sqs.send(
      new DeleteMessageBatchCommand({
        QueueUrl: url,
        Entries: batch.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })),
      }),
    );
  }
  return all;
}
