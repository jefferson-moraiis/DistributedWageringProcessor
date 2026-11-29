import { Clock, EventPublisher, Logger, Metrics, OutboxStore } from "../../application/ports";
import { OutboxBackoff } from "../../domain/messaging/outbox-message";
import { PollingLoop } from "./polling-loop";

export interface OutboxPublisherOptions {
  instanceId: string;
  batchSize: number;
  leaseMs: number;
  pollIntervalMs: number;
  backoff: OutboxBackoff;
  /** Test hook: kill the process right after claiming (lease held, nothing published). */
  crashAfterClaim?: boolean;
}

/**
 * Transactional-outbox relay. Safe with any number of concurrent publishers:
 *
 *   claim (short tx, SKIP LOCKED + lease)  ->  publish (no tx open)  ->  mark published
 *
 * Failure modes:
 * - crash after claim / during publish: lease expires, another publisher
 *   re-claims and publishes (possibly a duplicate — consumers dedup by eventId);
 * - publish ok but mark fails: same as above;
 * - broker down: message rescheduled with exponential backoff, never dropped.
 */
export class OutboxPublisherWorker {
  private readonly loop: PollingLoop;

  constructor(
    private readonly store: OutboxStore,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly options: OutboxPublisherOptions,
  ) {
    this.loop = new PollingLoop("outbox-publisher", options.pollIntervalMs, () => this.publishBatch(), logger);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** One claim/publish/mark cycle. Public so tests can drive it deterministically. */
  async publishBatch(): Promise<{ busy: boolean; published: number }> {
    const claimed = await this.store.claimDue(this.options.instanceId, this.options.batchSize, this.options.leaseMs);
    if (claimed.length && this.options.crashAfterClaim) {
      this.logger.warn("fault injection: crashing after outbox claim", { claimed: claimed.length });
      process.kill(process.pid, "SIGKILL");
    }
    if (claimed.length) {
      const result = await this.publisher.publish(claimed);
      const now = this.clock.now();
      await this.store.markPublished(result.published, now);

      const byId = new Map(claimed.map((m) => [m.id, m]));
      const lags = result.published
        .map((id) => byId.get(id))
        .filter((m) => m !== undefined)
        .map((m) => (now.getTime() - m.occurredAt.getTime()) / 1000);
      this.metrics.outboxPublished(result.published.length, lags);

      for (const failure of result.failed) {
        const msg = byId.get(failure.id);
        if (!msg) continue;
        msg.scheduleRetry(now, this.options.backoff);
        await this.store.reschedule(msg, failure.error);
      }
      if (result.failed.length) {
        this.metrics.outboxPublishFailed(result.failed.length);
        this.logger.warn("outbox publish failed; rescheduled", {
          failed: result.failed.length,
          error: result.failed[0]?.error,
        });
      }
    }
    const backlog = await this.store.backlog();
    this.metrics.outboxBacklog(backlog.pending, backlog.oldestAgeSeconds);
    return { busy: claimed.length === this.options.batchSize, published: claimed.length };
  }
}
