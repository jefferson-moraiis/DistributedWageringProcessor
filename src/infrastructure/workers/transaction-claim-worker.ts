import { Logger, TransactionClaim } from "../../application/ports";
import { LogContext } from "../observability/logger";
import { BackgroundService } from "./background-service";
import { PollingLoop } from "./polling-loop";

export interface TransactionClaimWorkerOptions {
  batchSize: number;
  pollIntervalMs: number;
}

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
