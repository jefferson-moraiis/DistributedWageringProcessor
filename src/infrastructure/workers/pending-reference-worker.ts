import { Logger, PendingReferenceQueue } from "../../application/ports";
import { ResolvePendingReference } from "../../application/wagering/resolve-pending-reference";
import { TransactionClaimWorker } from "./transaction-claim-worker";

export interface PendingReferenceWorkerOptions {
  batchSize: number;
  leaseMs: number;
  pollIntervalMs: number;
}

/**
 * Scheduled re-evaluation of PENDING_REFERENCE transactions. Each instance
 * leases a disjoint batch, then resolves each item in its own SQL
 * transaction (wallet lock first), under the original requestId. A crash
 * mid-batch just lets the lease expire; any instance picks the item up again.
 */
export function createPendingReferenceWorker(
  queue: PendingReferenceQueue,
  resolve: ResolvePendingReference,
  logger: Logger,
  options: PendingReferenceWorkerOptions,
): TransactionClaimWorker {
  return new TransactionClaimWorker(
    "pending-reference-worker",
    (limit) => queue.claimDue(limit, options.leaseMs),
    (claim) => resolve.execute(claim.transactionId, claim.requestId ?? claim.transactionId),
    logger,
    options,
  );
}
