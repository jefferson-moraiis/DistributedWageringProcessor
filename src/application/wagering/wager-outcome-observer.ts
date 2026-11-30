import { WagerTransactionStatus } from "../../domain/wagering/wager-transaction";
import { ApplicationError } from "../errors";
import { Logger, Metrics } from "../ports";
import { ExecutionContext, WagerCommand, WagerResult } from "./wager-command";

export interface ObservedAttempt {
  result: WagerResult;
  /** True when this attempt decided the transaction (false: replay / duplicate). */
  decided: boolean;
  duplicateMessage: boolean;
}

/**
 * Metrics and logs of a submission, kept out of the use case so the business
 * flow reads on its own (single responsibility). The requestId and the other
 * ids come from the log context set at the entry point.
 */
export class WagerOutcomeObserver {
  constructor(
    private readonly metrics: Metrics,
    private readonly logger: Logger,
  ) {}

  succeeded(cmd: WagerCommand, ctx: ExecutionContext, attempt: ObservedAttempt): void {
    const { result } = attempt;
    if (attempt.decided) {
      this.metrics.transactionDecided({
        source: ctx.source,
        kind: cmd.kind,
        status: result.status,
        failureCode: result.failureCode ?? undefined,
      });
      if (result.status === WagerTransactionStatus.PendingReference) {
        this.metrics.pendingReference("parked");
      }
    } else {
      this.metrics.duplicateDetected({
        source: ctx.source,
        layer: attempt.duplicateMessage ? "inbox" : "idempotency_key",
      });
    }
    this.logger.info(attempt.decided ? "wager transaction decided" : "wager transaction replayed", {
      transactionId: result.transactionId,
      walletId: cmd.walletId,
      providerId: cmd.providerId,
      kind: cmd.kind,
      status: result.status,
      failureCode: result.failureCode,
      idempotentReplay: result.idempotentReplay,
      duplicateMessage: attempt.duplicateMessage,
    });
  }

  idempotencyConflict(cmd: WagerCommand, ctx: ExecutionContext, error: ApplicationError): void {
    this.metrics.idempotencyConflict(ctx.source);
    this.logger.warn("idempotency conflict", { providerId: cmd.providerId, walletId: cmd.walletId, errorCode: error.code });
  }

  duration(ctx: ExecutionContext, seconds: number): void {
    this.metrics.processingDuration(ctx.source, seconds);
  }
}
