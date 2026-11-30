import {
  ChangeMessageVisibilityBatchCommand,
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  Message,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { Logger, Metrics } from "../../application/ports";
import { LogContext } from "../../infrastructure/observability/logger";
import { describeError } from "./failure-classifier";

/**
 * The four things the consumer does to a received message, and nothing else:
 * ack, retry later, park in the DLQ, give back. Each one is best effort and
 * logs instead of throwing — SQS redelivery and the redrive policy are the
 * backstop for anything that fails here.
 */
export class SqsMessageGateway {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queues: { queueUrl: string; dlqUrl: string },
    private readonly metrics: Metrics,
    private readonly logger: Logger,
  ) {}

  async ack(message: Message): Promise<void> {
    try {
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.queues.queueUrl, ReceiptHandle: message.ReceiptHandle }));
    } catch (error) {
      // Effects are committed; the redelivery will hit the inbox and be acked then.
      this.logger.warn("sqs ack failed; message will be redelivered and deduplicated", { error: describeError(error) });
    }
  }

  async retryLater(message: Message, delaySeconds: number, reason: string, error: unknown): Promise<void> {
    this.metrics.messageConsumed("retry_scheduled");
    this.logger.warn("transient failure; message will be retried", { reason, delaySeconds, error: describeError(error) });
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.queues.queueUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: delaySeconds,
        }),
      );
    } catch (e) {
      this.logger.warn("could not change visibility; default visibility timeout applies", { error: describeError(e) });
    }
  }

  /** Copies the message to the DLQ (with reason and requestId), then acks it. False if it could not be parked. */
  async deadLetter(message: Message, reason: string, error: unknown): Promise<boolean> {
    const requestId = LogContext.current().requestId;
    try {
      await this.sqs.send(
        new SendMessageCommand({
          QueueUrl: this.queues.dlqUrl,
          MessageBody: message.Body ?? "",
          MessageGroupId: message.Attributes?.MessageGroupId ?? "invalid",
          MessageDeduplicationId: message.MessageId,
          MessageAttributes: {
            reason: { DataType: "String", StringValue: reason },
            error: { DataType: "String", StringValue: describeError(error).slice(0, 500) || "-" },
            sourceMessageId: { DataType: "String", StringValue: message.MessageId ?? "-" },
            requestId: { DataType: "String", StringValue: typeof requestId === "string" ? requestId : (message.MessageId ?? "-") },
          },
        }),
      );
    } catch (e) {
      // Could not park it: leave it in the queue; the redrive policy is the backstop.
      this.logger.error("could not move message to DLQ", { reason, error: describeError(e) });
      return false;
    }
    await this.ack(message);
    this.metrics.messageDeadLettered(reason);
    this.metrics.messageConsumed("dead_lettered");
    this.logger.warn("message moved to DLQ", { reason, error: describeError(error) });
    return true;
  }

  /** Visibility back to 0: the messages are redelivered right away (shutdown, or behind a failed one). */
  async release(messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityBatchCommand({
          QueueUrl: this.queues.queueUrl,
          Entries: messages.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: 0 })),
        }),
      );
      for (let i = 0; i < messages.length; i++) this.metrics.messageConsumed("returned");
    } catch (error) {
      this.logger.warn("could not return messages to the queue", { error: describeError(error) });
    }
  }
}
