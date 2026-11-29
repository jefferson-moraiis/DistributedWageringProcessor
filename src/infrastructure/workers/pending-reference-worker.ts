import { Logger, PendingReferenceQueue } from "../../application/ports";
import { ResolvePendingReferenceUseCase } from "../../application/wagering/resolve-pending-reference";
import { LogContext } from "../observability/logger";
import { PollingLoop } from "./polling-loop";

export interface PendingReferenceWorkerOptions {
  batchSize: number;
  leaseMs: number;
  pollIntervalMs: number;
}

/**
 * Scheduled re-evaluation of PENDING_REFERENCE transactions. Each instance
 * leases a disjoint batch, then resolves each item in its own SQL
 * transaction (wallet lock first). A crash mid-batch just lets the lease
 * expire; the item is picked up again by any instance.
 */
export class PendingReferenceWorker {
  private readonly loop: PollingLoop;

  constructor(
    private readonly queue: PendingReferenceQueue,
    private readonly resolve: ResolvePendingReferenceUseCase,
    private readonly logger: Logger,
    private readonly options: PendingReferenceWorkerOptions,
  ) {
    this.loop = new PollingLoop("pending-reference-worker", options.pollIntervalMs, () => this.runBatch(), logger);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  async runBatch(): Promise<{ busy: boolean; processed: number }> {
    const claims = await this.queue.claimDue(this.options.batchSize, this.options.leaseMs);
    for (const claim of claims) {
      await LogContext.run({ correlationId: claim.transactionId, transactionId: claim.transactionId, walletId: claim.walletId }, async () => {
        try {
          await this.resolve.execute(claim.transactionId, claim.transactionId);
        } catch (error) {
          // Left leased: it becomes due again when the lease expires.
          this.logger.warn("pending reference re-evaluation failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }
    return { busy: claims.length === this.options.batchSize, processed: claims.length };
  }
}
