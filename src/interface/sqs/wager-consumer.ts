import { Message, MessageSystemAttributeName, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { Logger, Metrics } from "../../application/ports";
import { RecordWagerFailure } from "../../application/wagering/record-wager-failure";
import { SubmitWagerTransaction } from "../../application/wagering/submit-wager-transaction";
import { FailureCode } from "../../domain/wagering/failure-code";
import { LogContext } from "../../infrastructure/observability/logger";
import { BackgroundService } from "../../infrastructure/workers/background-service";
import { classifyFailure, describeError, RetryBudget } from "./failure-classifier";
import { SqsMessageGateway } from "./sqs-message-gateway";
import { ParsedWagerMessage, parseWagerMessage } from "./wager-message";

export interface WagerConsumerOptions extends RetryBudget {
  queueUrl: string;
  dlqUrl: string;
  consumerName: string;
  waitTimeSeconds: number;
  visibilityTimeoutSeconds: number;
  batchSize: number;
  shutdownTimeoutMs: number;
}

export class SqsWagerConsumer implements BackgroundService {
  readonly name = "sqs-wager-consumer";
  private running = false;
  private loopPromise: Promise<void> | undefined;
  private abort: AbortController | undefined;
  private readonly gateway: SqsMessageGateway;
  private active = 0;
  private abandoned = false;

  constructor(
    private readonly sqs: SQSClient,
    private readonly submit: SubmitWagerTransaction,
    private readonly recordFailure: RecordWagerFailure,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly options: WagerConsumerOptions,
  ) {
    this.gateway = new SqsMessageGateway(sqs, options, metrics, logger);
  }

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
    if (timedOut) this.abandoned = true;
    const fields = { timedOut, abandoned: timedOut ? this.active : 0 };
    if (timedOut) this.logger.warn("sqs consumer stopped", fields);
    else this.logger.info("sqs consumer stopped", fields);
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (this.running) {
      this.abort = new AbortController();
      let messages: Message[];
      try {
        messages = await this.receive(this.abort.signal);
        failures = 0;
      } catch (error) {
        if (!this.running) break;
        failures += 1;
        this.logger.warn("sqs receive failed", { failures, error: describeError(error) });
        await Bun.sleep(Math.min(500 * 2 ** failures, 30_000));
        continue;
      }
      if (messages.length) await this.handleBatch(messages);
    }
  }

  private async receive(abortSignal: AbortSignal): Promise<Message[]> {
    const res = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.options.queueUrl,
        MaxNumberOfMessages: this.options.batchSize,
        WaitTimeSeconds: this.options.waitTimeSeconds,
        VisibilityTimeout: this.options.visibilityTimeoutSeconds,
        MessageSystemAttributeNames: [MessageSystemAttributeName.ApproximateReceiveCount, MessageSystemAttributeName.MessageGroupId],
      }),
      { abortSignal },
    );
    return res.Messages ?? [];
  }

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
        if (!this.abandoned) await this.gateway.release(group.slice(i));
        return;
      }
      this.active += 1;
      let done: boolean;
      try {
        done = await this.handleOne(group[i]!);
      } finally {
        this.active -= 1;
      }
      if (!done) {
        if (!this.abandoned) await this.gateway.release(group.slice(i + 1));
        return;
      }
    }
  }

  private leftToBroker(): boolean {
    if (!this.abandoned) return false;
    this.logger.warn("stop deadline passed; message left to SQS (redelivered, deduplicated by the inbox)");
    return true;
  }

  private handleOne(message: Message): Promise<boolean> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? "1");
    return LogContext.run({ requestId: message.MessageId, sqsMessageId: message.MessageId, receiveCount }, async () => {
      let parsed: ParsedWagerMessage;
      try {
        parsed = parseWagerMessage(message.Body, this.options.consumerName);
      } catch (error) {
        if (this.leftToBroker()) return false;
        return this.gateway.deadLetter(message, "INVALID_MESSAGE", error);
      }
      const { command, ctx } = parsed;
      LogContext.assign({
        requestId: ctx.requestId,
        messageId: parsed.messageId,
        correlationId: ctx.correlationId,
        walletId: command.walletId,
        providerId: command.providerId,
      });

      try {
        const outcome = await this.submit.execute(command, ctx);
        LogContext.assign({ transactionId: outcome.result.transactionId });
        if (this.leftToBroker()) return false;
        await this.gateway.ack(message);
        this.metrics.messageConsumed("acked");
        return true;
      } catch (error) {
        if (this.leftToBroker()) return false;
        const disposition = classifyFailure(error, receiveCount, this.options);
        if (disposition.type === "retry") {
          await this.gateway.retryLater(message, disposition.delaySeconds, disposition.reason, error);
          return false;
        }
        if (disposition.recordFailure) {
          await this.recordFailure.execute(command, FailureCode.ProcessingRetriesExhausted, ctx);
        }
        return this.gateway.deadLetter(message, disposition.reason, error);
      }
    });
  }
}
