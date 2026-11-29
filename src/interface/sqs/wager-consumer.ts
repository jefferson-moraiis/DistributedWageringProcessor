import {
  ChangeMessageVisibilityBatchCommand,
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  Message,
  MessageSystemAttributeName,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { sha256OfCanonicalJson } from "../../application/canonical-json";
import { ApplicationError } from "../../application/errors";
import { Logger, Metrics } from "../../application/ports";
import { RecordWagerFailureUseCase } from "../../application/wagering/record-wager-failure";
import { SubmitWagerTransactionUseCase } from "../../application/wagering/submit-wager-transaction";
import { ExecutionContext, WagerCommand } from "../../application/wagering/wager-command";
import { DomainError } from "../../domain/shared/domain-error";
import { FailureCode } from "../../domain/wagering/failure-code";
import { LogContext } from "../../infrastructure/observability/logger";
import { parse, parseWagerCommand, wagerMessageContract } from "../contracts";

export interface WagerConsumerOptions {
  queueUrl: string;
  dlqUrl: string;
  consumerName: string;
  waitTimeSeconds: number;
  visibilityTimeoutSeconds: number;
  batchSize: number;
  maxAttempts: number;
  retryBaseSeconds: number;
  retryMaxSeconds: number;
  shutdownTimeoutMs: number;
  /** Test hook: SIGKILL the process after commit, before deleting the message. */
  crashAfterCommitBeforeAck?: boolean;
}

type Disposition =
  | { type: "retry"; delaySeconds: number; reason: string }
  | { type: "dead-letter"; reason: string; recordFailure: boolean };

/**
 * Consumes `wager-transactions.fifo` through the same use case as HTTP.
 *
 * - ack (DeleteMessage) only after the SQL transaction committed;
 * - business outcomes (PROCESSED / REJECTED / PENDING_REFERENCE) are acked;
 * - transient failures: visibility timeout set to an exponential backoff,
 *   so SQS redelivers later; FIFO keeps the rest of the group behind it;
 * - permanent failures (malformed message, idempotency conflict, attempts
 *   exhausted): copied to the DLQ with a reason, then deleted;
 * - redelivery of an already-committed message is absorbed by the inbox.
 *
 * Messages of one MessageGroupId (walletId) are handled in order, groups in
 * parallel. On SIGTERM, the message being processed finishes; every message
 * received but not started gets its visibility reset to 0.
 */
export class SqsWagerConsumer {
  private running = false;
  private loopPromise: Promise<void> | undefined;
  private abort: AbortController | undefined;

  constructor(
    private readonly sqs: SQSClient,
    private readonly submit: SubmitWagerTransactionUseCase,
    private readonly recordFailure: RecordWagerFailureUseCase,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly options: WagerConsumerOptions,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
    this.logger.info("sqs consumer started", { queue: this.options.queueUrl });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort?.abort();
    const timedOut = await Promise.race([
      this.loopPromise?.then(() => false),
      Bun.sleep(this.options.shutdownTimeoutMs).then(() => true),
    ]);
    this.logger.info("sqs consumer stopped", { timedOut });
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (this.running) {
      this.abort = new AbortController();
      let messages: Message[];
      try {
        const res = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.options.queueUrl,
            MaxNumberOfMessages: this.options.batchSize,
            WaitTimeSeconds: this.options.waitTimeSeconds,
            VisibilityTimeout: this.options.visibilityTimeoutSeconds,
            MessageSystemAttributeNames: [
              MessageSystemAttributeName.ApproximateReceiveCount,
              MessageSystemAttributeName.MessageGroupId,
            ],
          }),
          { abortSignal: this.abort.signal },
        );
        messages = res.Messages ?? [];
        failures = 0;
      } catch (error) {
        if (!this.running) break;
        failures += 1;
        this.logger.warn("sqs receive failed", { failures, error: describe(error) });
        await Bun.sleep(Math.min(500 * 2 ** failures, 30_000));
        continue;
      }
      if (messages.length) await this.handleBatch(messages);
    }
  }

  /** Public for tests. */
  async handleBatch(messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const m of messages) {
      const key = m.Attributes?.MessageGroupId ?? m.MessageId ?? "unknown";
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    await Promise.all([...groups.values()].map((g) => this.handleGroup(g)));
  }

  private async handleGroup(group: Message[]): Promise<void> {
    for (let i = 0; i < group.length; i++) {
      if (!this.running) {
        await this.release(group.slice(i));
        return;
      }
      const done = await this.handleOne(group[i]!);
      if (!done) {
        // Keep per-wallet order: the rest of the group waits behind the failed one.
        await this.release(group.slice(i + 1));
        return;
      }
    }
  }

  /** Returns true when the message left the queue (acked or dead-lettered). */
  private handleOne(message: Message): Promise<boolean> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? "1");
    return LogContext.run({ sqsMessageId: message.MessageId, receiveCount }, async () => {
      let command: WagerCommand;
      let ctx: ExecutionContext;
      try {
        const envelope = parse(wagerMessageContract, JSON.parse(message.Body ?? ""), "message");
        const { idempotencyKey, ...data } = envelope.data;
        command = parseWagerCommand(data, idempotencyKey);
        ctx = {
          source: "sqs",
          correlationId: envelope.correlationId ?? envelope.messageId,
          causationId: envelope.messageId,
          inbox: {
            consumerName: this.options.consumerName,
            messageId: envelope.messageId,
            payloadHash: sha256OfCanonicalJson({ type: envelope.type, data: envelope.data }),
          },
        };
        LogContext.assign({
          messageId: envelope.messageId,
          correlationId: ctx.correlationId,
          walletId: command.walletId,
          providerId: command.providerId,
        });
      } catch (error) {
        return this.deadLetter(message, "INVALID_MESSAGE", error);
      }

      try {
        const outcome = await this.submit.execute(command, ctx);
        // --- the SQL transaction is committed at this point ---
        if (this.options.crashAfterCommitBeforeAck) {
          this.logger.warn("fault injection: crashing after commit, before ack");
          process.kill(process.pid, "SIGKILL");
          await Bun.sleep(60_000);
        }
        LogContext.assign({ transactionId: outcome.result.transactionId });
        await this.ack(message);
        this.metrics.messageConsumed("acked");
        return true;
      } catch (error) {
        const disposition = this.classify(error, receiveCount);
        if (disposition.type === "retry") {
          await this.scheduleRetry(message, disposition.delaySeconds, disposition.reason, error);
          return false;
        }
        if (disposition.recordFailure) {
          await this.recordFailure.execute(command, FailureCode.ProcessingRetriesExhausted, ctx);
        }
        return this.deadLetter(message, disposition.reason, error);
      }
    });
  }

  private classify(error: unknown, receiveCount: number): Disposition {
    // Permanent: retrying the same message can never succeed.
    if (error instanceof DomainError || (error instanceof ApplicationError && !error.retryable && error.code !== "INTEGRITY_VIOLATION")) {
      return { type: "dead-letter", reason: (error as { code: string }).code, recordFailure: false };
    }
    // Transient (or unknown): retry with backoff until the attempt budget is spent.
    const reason = error instanceof ApplicationError ? error.code : "UNEXPECTED_ERROR";
    if (receiveCount >= this.options.maxAttempts) {
      return { type: "dead-letter", reason: "RETRIES_EXHAUSTED", recordFailure: true };
    }
    const delaySeconds = Math.min(this.options.retryBaseSeconds * 2 ** (receiveCount - 1), this.options.retryMaxSeconds);
    return { type: "retry", delaySeconds, reason };
  }

  private async ack(message: Message): Promise<void> {
    try {
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.options.queueUrl, ReceiptHandle: message.ReceiptHandle }));
    } catch (error) {
      // Effects are committed; the redelivery will hit the inbox and be acked then.
      this.logger.warn("sqs ack failed; message will be redelivered and deduplicated", { error: describe(error) });
    }
  }

  private async scheduleRetry(message: Message, delaySeconds: number, reason: string, error: unknown): Promise<void> {
    this.metrics.messageConsumed("retry_scheduled");
    this.logger.warn("transient failure; message will be retried", { reason, delaySeconds, error: describe(error) });
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.options.queueUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: delaySeconds,
        }),
      );
    } catch (e) {
      this.logger.warn("could not change visibility; default visibility timeout applies", { error: describe(e) });
    }
  }

  private async deadLetter(message: Message, reason: string, error: unknown): Promise<boolean> {
    try {
      await this.sqs.send(
        new SendMessageCommand({
          QueueUrl: this.options.dlqUrl,
          MessageBody: message.Body ?? "",
          MessageGroupId: message.Attributes?.MessageGroupId ?? "invalid",
          MessageDeduplicationId: message.MessageId,
          MessageAttributes: {
            reason: { DataType: "String", StringValue: reason },
            error: { DataType: "String", StringValue: describe(error).slice(0, 500) || "-" },
            sourceMessageId: { DataType: "String", StringValue: message.MessageId ?? "-" },
          },
        }),
      );
    } catch (e) {
      // Could not park it: leave it in the queue; the redrive policy is the backstop.
      this.logger.error("could not move message to DLQ", { reason, error: describe(e) });
      return false;
    }
    await this.ack(message);
    this.metrics.messageDeadLettered(reason);
    this.metrics.messageConsumed("dead_lettered");
    this.logger.warn("message moved to DLQ", { reason, error: describe(error) });
    return true;
  }

  private async release(messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityBatchCommand({
          QueueUrl: this.options.queueUrl,
          Entries: messages.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: 0 })),
        }),
      );
      for (let i = 0; i < messages.length; i++) this.metrics.messageConsumed("returned");
    } catch (error) {
      this.logger.warn("could not return messages to the queue", { error: describe(error) });
    }
  }
}

function describe(error: unknown): string {
  if (error instanceof ApplicationError || error instanceof DomainError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
