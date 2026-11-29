import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransactionFailed } from "../../domain/wagering/events";
import { FailureCode } from "../../domain/wagering/failure-code";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Clock, IdGenerator, Logger, Metrics, UnitOfWork } from "../ports";
import { computeWagerPayloadHash, ExecutionContext, WagerCommand } from "./wager-command";

export interface RecordWagerFailureDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  metrics: Metrics;
  logger: Logger;
}

/**
 * Marks a transaction FAILED after its message exhausted the retry budget,
 * so the outcome is auditable and a later replay of the same key answers
 * FAILED instead of trying again. Best effort: if the database is the thing
 * that is down, there is nothing to write and the message still goes to the
 * DLQ, where it remains the audit trail.
 */
export class RecordWagerFailureUseCase {
  constructor(private readonly deps: RecordWagerFailureDeps) {}

  async execute(cmd: WagerCommand, code: FailureCode, ctx: ExecutionContext): Promise<boolean> {
    try {
      return await this.deps.uow.run(async (scope) => {
        const wallet = await scope.wallets.lockById(cmd.walletId);
        if (!wallet) return false;
        const now = this.deps.clock.now();

        let tx = await scope.transactions.findByIdempotencyKey(cmd.idempotencyKey);
        let isNew = false;
        if (tx) {
          if (tx.isTerminal()) return false;
        } else {
          if (await scope.transactions.findByExternalId(cmd.providerId, cmd.externalTransactionId)) return false;
          tx = WagerTransaction.create({
            id: this.deps.ids.next(),
            providerId: cmd.providerId,
            externalTransactionId: cmd.externalTransactionId,
            idempotencyKey: cmd.idempotencyKey,
            payloadHash: computeWagerPayloadHash(cmd),
            walletId: cmd.walletId,
            playerId: cmd.playerId,
            roundId: cmd.roundId,
            gameId: cmd.gameId,
            kind: cmd.kind,
            money: cmd.money,
            referenceExternalTransactionId: cmd.referenceExternalTransactionId,
            createdAt: now,
          });
          isNew = true;
        }
        tx.fail(code, now);
        if (isNew) await scope.transactions.insert(tx);
        else await scope.transactions.update(tx);
        await scope.outbox.enqueue([
          OutboxMessage.enqueue(
            WagerTransactionFailed.from(tx, {
              eventId: this.deps.ids.next(),
              correlationId: ctx.correlationId,
              causationId: ctx.causationId,
              occurredAt: now,
            }),
          ),
        ]);
        this.deps.metrics.transactionDecided({ source: ctx.source, kind: cmd.kind, status: tx.status, failureCode: code });
        this.deps.logger.warn("wager transaction marked FAILED", {
          transactionId: tx.id,
          walletId: tx.walletId,
          providerId: tx.providerId,
          failureCode: code,
        });
        return true;
      });
    } catch (error) {
      this.deps.logger.error("could not record wager failure", {
        walletId: cmd.walletId,
        providerId: cmd.providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
