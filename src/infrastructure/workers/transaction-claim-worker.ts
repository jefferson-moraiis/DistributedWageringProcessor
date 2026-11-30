import { Logger, TransactionClaim } from "../../application/ports";
import { LogContext } from "../observability/logger";
import { BackgroundService } from "./background-service";
import { PollingLoop } from "./polling-loop";

export interface TransactionClaimWorkerOptions {
  batchSize: number;
  pollIntervalMs: number;
}

/**
 * Polls for a batch of claimed transactions and handles each one in its own
 * unit of work, inside a log context carrying the transaction's original
 * requestId, so the logs of a resumed transaction join the request that
 * created it. A failed item is left to its lease and picked up again later.
 *
 * What to claim and how to handle it are injected: one class serves the
 * pending-reference and stalled-transaction workers (open for extension,
 * closed for modification).
 */
export class TransactionClaimWorker implements BackgroundService {
  private readonly loop: PollingLoop;

  constructor(
    readonly name: string,
    private readonly claim: (limit: number) => Promise<TransactionClaim[]>,
    private readonly handle: (claim: TransactionClaim) => Promise<unknown>,
    private readonly logger: Logger,
    private readonly options: TransactionClaimWorkerOptions,
  ) {
    this.loop = new PollingLoop(name, options.pollIntervalMs, () => this.runBatch(), logger);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** One claim/handle cycle. Public so tests can drive it deterministically. */
  async runBatch(): Promise<{ busy: boolean; processed: number }> {
    const claims = await this.claim(this.options.batchSize);
    for (const claim of claims) {
      const requestId = claim.requestId ?? claim.transactionId;
      await LogContext.run(
        { requestId, correlationId: requestId, transactionId: claim.transactionId, walletId: claim.walletId, worker: this.name },
        async () => {
          try {
            await this.handle(claim);
          } catch (error) {
            this.logger.warn(`${this.name}: item failed, will be retried after its lease`, {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        },
      );
    }
    return { busy: claims.length === this.options.batchSize, processed: claims.length };
  }
}
