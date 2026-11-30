import { ReferenceRetryPolicy } from "../../domain/wagering/reference-retry-policy";
import { WagerTransactionStatus } from "../../domain/wagering/wager-transaction";
import { Clock, Logger, Metrics, UnitOfWork } from "../ports";
import { retryOnConcurrencyConflict } from "../retry";
import { WagerDecider } from "./wager-decider";

export type ResolutionResult = "skipped" | "resolved" | "rejected" | "rescheduled";

export interface ResolvePendingReferenceDeps {
  uow: UnitOfWork;
  clock: Clock;
  retryPolicy: ReferenceRetryPolicy;
  decider: WagerDecider;
  metrics: Metrics;
  logger: Logger;
}

/**
 * Re-evaluates one PENDING_REFERENCE transaction. Lock order is the same as
 * the submit path (wallet row first, then the transaction row), so the two
 * can never deadlock each other.
 */
export interface ResolvePendingReference {
  execute(transactionId: string, requestId: string): Promise<ResolutionResult>;
}

export class ResolvePendingReferenceUseCase implements ResolvePendingReference {
  constructor(private readonly deps: ResolvePendingReferenceDeps) {}

  /** `requestId`: the request that originally brought the transaction in, so its trace continues here. */
  async execute(transactionId: string, requestId: string): Promise<ResolutionResult> {
    const result = await retryOnConcurrencyConflict(() => this.attempt(transactionId, requestId), {
      operation: "resolve_pending_reference",
      maxAttempts: 3,
      metrics: this.deps.metrics,
    });
    if (result !== "skipped") {
      this.deps.metrics.pendingReference(result);
    }
    return result;
  }

  private attempt(transactionId: string, requestId: string): Promise<ResolutionResult> {
    return this.deps.uow.run(async (scope) => {
      const peek = await scope.transactions.findById(transactionId);
      if (!peek || peek.status !== WagerTransactionStatus.PendingReference) return "skipped";

      const wallet = await scope.wallets.lockById(peek.walletId);
      const tx = await scope.transactions.lockById(transactionId);
      if (!wallet || !tx || tx.status !== WagerTransactionStatus.PendingReference) return "skipped";

      const now = this.deps.clock.now();
      const outcome = await this.deps.decider.decide(scope, {
        tx,
        wallet,
        retry: this.deps.retryPolicy.next(tx.referenceAttempts, tx.createdAt, now),
        isNew: false,
        ctx: { source: "worker", requestId, correlationId: requestId, causationId: tx.id },
        at: now,
      });

      const result: ResolutionResult =
        outcome.type === "processed" ? "resolved" : outcome.type === "rejected" ? "rejected" : "rescheduled";
      this.deps.logger.info("pending reference re-evaluated", {
        transactionId: tx.id,
        walletId: tx.walletId,
        providerId: tx.providerId,
        result,
        failureCode: tx.failureCode,
        attempts: tx.referenceAttempts,
      });
      return result;
    });
  }
}
