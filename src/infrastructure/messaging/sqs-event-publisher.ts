import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import { EventPublisher, PublishResult } from "../../application/ports";
import { OutboxMessage } from "../../domain/messaging/outbox-message";

/**
 * Publishes outbox events to a FIFO queue.
 * - MessageGroupId = aggregateId (ordering per aggregate at the broker);
 * - MessageDeduplicationId = eventId (broker-side dedup inside its 5-minute
 *   window — an optimization; consumers must still dedup by eventId).
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async publish(messages: OutboxMessage[]): Promise<PublishResult> {
    const result: PublishResult = { published: [], failed: [] };
    for (let i = 0; i < messages.length; i += 10) {
      const chunk = messages.slice(i, i + 10);
      try {
        const res = await this.sqs.send(
          new SendMessageBatchCommand({
            QueueUrl: this.queueUrl,
            Entries: chunk.map((m, idx) => ({
              Id: String(idx),
              MessageBody: JSON.stringify(m.payload),
              MessageGroupId: m.aggregateId,
              MessageDeduplicationId: m.id,
              MessageAttributes: {
                eventType: { DataType: "String", StringValue: m.eventType },
                eventId: { DataType: "String", StringValue: m.id },
              },
            })),
          }),
        );
        for (const ok of res.Successful ?? []) {
          const msg = chunk[Number(ok.Id)];
          if (msg) result.published.push(msg.id);
        }
        for (const ko of res.Failed ?? []) {
          const msg = chunk[Number(ko.Id)];
          if (msg) result.failed.push({ id: msg.id, error: `${ko.Code}: ${ko.Message ?? ""}` });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        for (const msg of chunk) result.failed.push({ id: msg.id, error: reason });
      }
    }
    return result;
  }
}
