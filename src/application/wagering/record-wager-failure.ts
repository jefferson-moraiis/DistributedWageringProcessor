import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransactionFailed } from "../../domain/wagering/events";
import { FailureCode } from "../../domain/wagering/failure-code";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Clock, IdGenerator, Logger, Metrics, UnitOfWork } from "../ports";
import { computeWagerPayloadHash, eventContextFor, ExecutionContext, newWagerTransaction, WagerCommand } from "./wager-command";

export interface RecordWagerFailureDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  metrics: Metrics;
  logger: Logger;
}

/**
 * Marks a transaction FAILED after its message exhausted the retry budget
 * (including one left PENDING at intake),
 * so the outcome is auditable and a later replay of the same key answers
 * FAILED instead of trying again. Best effort: if the database is the thing
 * that is down, there is nothing to write and the message still goes to the
 * DLQ, where it remains the audit trail.
 */
export interface RecordWagerFailure {
  execute(cmd: WagerCommand, code: FailureCode, ctx: ExecutionContext): Promise<boolean>;
}

export class RecordWagerFailureUseCase implements RecordWagerFailure {
  constructor(private readonly deps: RecordWagerFailureDeps) {}

  async execute(cmd: WagerCommand, code: FailureCode, ctx: ExecutionContext): Promise<boolean> {
    const payloadHash = computeWagerPayloadHash(cmd);
    let decided: WagerTransaction | undefined;
    try {
      decided = await this.deps.uow.run(async (scope) => {
        // The payload hash covers walletId, so a matching row is always on this wallet.
        const wallet = await scope.wallets.lockById(cmd.walletId);
        if (!wallet) return undefined;
        if (await scope.rejections.findByIdempotencyKey(cmd.idempotencyKey)) return undefined;
        const now = this.deps.clock.now();

        let tx = await scope.transactions.findByIdempotencyKey(cmd.idempotencyKey);
        let isNew = false;
        if (tx) {
          // Only the operation this row belongs to may be decided here (SOL-02):
          // same key with another payload is someone else's transaction.
          if (tx.isTerminal() || !tx.matchesPayload(payloadHash)) return undefined;
        } else {
          if (await scope.transactions.findByExternalId(cmd.providerId, cmd.externalTransactionId)) return undefined;
          tx = newWagerTransaction(cmd, { id: this.deps.ids.next(), payloadHash, requestId: ctx.requestId, createdAt: now });
          isNew = true;
        }
        tx.fail(code, now);
        if (isNew) await scope.transactions.insert(tx);
        else await scope.transactions.update(tx);
        await scope.outbox.enqueue([OutboxMessage.enqueue(WagerTransactionFailed.from(tx, eventContextFor(ctx, this.deps.ids.next(), now)))]);
        return tx;
      });
    } catch (error) {
      this.deps.logger.error("could not record wager failure", {
        walletId: cmd.walletId,
        providerId: cmd.providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    if (!decided) return false;
    // Only now is FAILED committed: signal it (SOL-06).
    this.deps.metrics.transactionDecided({ source: ctx.source, kind: cmd.kind, status: decided.status, failureCode: code });
    this.deps.logger.warn("wager transaction marked FAILED", {
      transactionId: decided.id,
      walletId: decided.walletId,
      providerId: decided.providerId,
      failureCode: code,
    });
    return true;
  }
}
