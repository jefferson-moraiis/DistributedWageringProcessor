import { Logger, Metrics, UnitOfWork } from "../ports";
import { SubmitWagerTransaction } from "./submit-wager-transaction";
import { commandOf } from "./wager-command";

export type RecoveryResult = "skipped" | "recovered";

export interface RecoverStalledTransaction {
  execute(transactionId: string, requestId: string | undefined): Promise<RecoveryResult>;
}

/**
 * Finishes a transaction left PENDING by an interrupted request.
 *
 * The stored row carries the whole command, so it is replayed through the
 * regular submit path, with the original requestId: same wallet lock, same
 * idempotency rules, same events. If the provider retries at the same time,
 * the wallet lock serializes both and the loser sees a replay — the
 * transaction is applied once either way.
 */
export class RecoverStalledTransactionUseCase implements RecoverStalledTransaction {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly submit: SubmitWagerTransaction,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
  ) {}

  async execute(transactionId: string, requestId: string | undefined): Promise<RecoveryResult> {
    const tx = await this.uow.read((s) => s.transactions.findById(transactionId));
    if (!tx || !tx.awaitsProcessing()) return "skipped";

    const traceId = requestId ?? tx.id;
    const { result } = await this.submit.execute(commandOf(tx), {
      source: "worker",
      requestId: traceId,
      correlationId: traceId,
      causationId: tx.id,
    });
    this.metrics.stalledTransactionRecovered();
    this.logger.warn("stalled transaction recovered", {
      transactionId: tx.id,
      walletId: tx.walletId,
      providerId: tx.providerId,
      status: result.status,
      failureCode: result.failureCode,
    });
    return "recovered";
  }
}
