import { Logger, Metrics, StalledTransactionQueue } from "../../application/ports";
import { RecoverStalledTransaction } from "../../application/wagering/recover-stalled-transaction";
import { TransactionClaimWorker } from "./transaction-claim-worker";

export interface StalledTransactionWorkerOptions {
  batchSize: number;
  stalledAfterMs: number;
  pollIntervalMs: number;
}

export function createStalledTransactionWorker(
  queue: StalledTransactionQueue,
  recover: RecoverStalledTransaction,
  metrics: Metrics,
  logger: Logger,
  options: StalledTransactionWorkerOptions,
): TransactionClaimWorker {
  return new TransactionClaimWorker(
    "stalled-transaction-worker",
    async (limit) => {
      const claims = await queue.claimStalled(limit, options.stalledAfterMs);
      const intake = await queue.pendingIntake();
      metrics.pendingIntake(intake.pending, intake.oldestAgeSeconds);
      return claims;
    },
    (claim) => recover.execute(claim.transactionId, claim.requestId),
    logger,
    options,
  );
}
