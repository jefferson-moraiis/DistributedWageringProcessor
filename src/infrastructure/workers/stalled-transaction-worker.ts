import { Logger, Metrics, StalledTransactionQueue } from "../../application/ports";
import { RecoverStalledTransaction } from "../../application/wagering/recover-stalled-transaction";
import { TransactionClaimWorker } from "./transaction-claim-worker";

export interface StalledTransactionWorkerOptions {
  batchSize: number;
  /** PENDING for longer than this = the request that registered it was interrupted. */
  stalledAfterMs: number;
  pollIntervalMs: number;
}

/**
 * Finishes transactions left PENDING by interrupted requests (and keeps the
 * `wagering_transactions_pending*` gauges current, so a growing backlog of
 * PENDING rows is visible on a dashboard before anyone has to look for it).
 */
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
