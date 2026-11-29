import { InboxMessage } from "../../domain/messaging/inbox-message";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransactionRejected } from "../../domain/wagering/events";
import { FailureCode } from "../../domain/wagering/failure-code";
import { ReferenceRetryPolicy } from "../../domain/wagering/reference-retry-policy";
import { settleWagerTransaction } from "../../domain/wagering/wager-settlement";
import { WagerTransaction, WagerTransactionStatus } from "../../domain/wagering/wager-transaction";
import { ExternalTransactionConflictError, IdempotencyConflictError, InboxPayloadConflictError } from "../errors";
import { Clock, IdGenerator, Logger, Metrics, TransactionScope, UnitOfWork } from "../ports";
import { retryOnConcurrencyConflict } from "../retry";
import { WagerDecisionRecorder } from "./decision-recorder";
import {
  computeWagerPayloadHash,
  ExecutionContext,
  replayOrConflict,
  toWagerResult,
  WagerCommand,
  WagerOutcome,
} from "./wager-command";

export interface SubmitWagerDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  retryPolicy: ReferenceRetryPolicy;
  recorder: WagerDecisionRecorder;
  metrics: Metrics;
  logger: Logger;
}

type Attempt = WagerOutcome & { decided: boolean; kind: string };

/**
 * Single entry point for BET / WIN / LOSS / REFUND / ROLLBACK, used verbatim
 * by the HTTP controller and the SQS consumer.
 *
 * One SQL transaction per attempt:
 *   1. inbox insert (queue only)       -> duplicate delivery stops here
 *   2. SELECT wallet FOR UPDATE        -> per-wallet serialization point
 *   3. idempotency lookup              -> replay or conflict
 *   4. settle (pure domain)            -> processed / rejected / pending
 *   5. tx row + wallet + ledger + outbox, then COMMIT
 *
 * Lost races (unique violation on the idempotency constraints, deadlock,
 * version check) are retried from scratch; the retry sees the winner's commit
 * and turns into a replay, so no retry can duplicate an effect.
 */
export class SubmitWagerTransactionUseCase {
  constructor(private readonly deps: SubmitWagerDeps) {}

  async execute(cmd: WagerCommand, ctx: ExecutionContext): Promise<WagerOutcome> {
    const started = performance.now();
    const payloadHash = computeWagerPayloadHash(cmd);
    try {
      const attempt = await retryOnConcurrencyConflict(() => this.attempt(cmd, payloadHash, ctx), {
        operation: "submit_wager_transaction",
        maxAttempts: 5,
        metrics: this.deps.metrics,
      });
      this.observe(cmd, ctx, attempt);
      return { result: attempt.result, duplicateMessage: attempt.duplicateMessage };
    } catch (error) {
      if (error instanceof IdempotencyConflictError || error instanceof ExternalTransactionConflictError) {
        this.deps.metrics.idempotencyConflict(ctx.source);
        this.deps.logger.warn("idempotency conflict", {
          providerId: cmd.providerId,
          walletId: cmd.walletId,
          errorCode: error.code,
        });
      }
      throw error;
    } finally {
      this.deps.metrics.processingDuration(ctx.source, (performance.now() - started) / 1000);
    }
  }

  private attempt(cmd: WagerCommand, payloadHash: string, ctx: ExecutionContext): Promise<Attempt> {
    return this.deps.uow.run(async (scope) => {
      const now = this.deps.clock.now();

      if (ctx.inbox) {
        const inserted = await scope.inbox.tryInsert(this.inboxRecord(ctx.inbox, now));
        if (!inserted) {
          return this.duplicateDelivery(scope, cmd, ctx.inbox);
        }
      }

      // Serialization point. Every writer of this wallet waits here until the
      // current holder commits; READ COMMITTED then gives us its result.
      const wallet = await scope.wallets.lockById(cmd.walletId);

      const existing = await scope.transactions.findByIdempotencyKey(cmd.idempotencyKey);
      if (existing) {
        return { result: replayOrConflict(existing, payloadHash), duplicateMessage: false, decided: false, kind: cmd.kind };
      }
      const sameExternal = await scope.transactions.findByExternalId(cmd.providerId, cmd.externalTransactionId);
      if (sameExternal) {
        throw new ExternalTransactionConflictError(cmd.providerId, cmd.externalTransactionId);
      }

      if (!wallet) {
        // Nothing to attach a transaction row to (FK): record the rejection as an event only.
        await scope.outbox.enqueue([
          OutboxMessage.enqueue(
            WagerTransactionRejected.unpersisted(
              {
                providerId: cmd.providerId,
                externalTransactionId: cmd.externalTransactionId,
                walletId: cmd.walletId,
                playerId: cmd.playerId,
                roundId: cmd.roundId,
                gameId: cmd.gameId,
                kind: cmd.kind,
                money: cmd.money.toJSON(),
                failureCode: FailureCode.WalletNotFound,
              },
              { eventId: this.deps.ids.next(), correlationId: ctx.correlationId, causationId: ctx.causationId, occurredAt: now },
            ),
          ),
        ]);
        return {
          result: {
            transactionId: null,
            status: WagerTransactionStatus.Rejected,
            balance: null,
            failureCode: FailureCode.WalletNotFound,
            idempotentReplay: false,
          },
          duplicateMessage: false,
          decided: true,
          kind: cmd.kind,
        };
      }

      const tx = WagerTransaction.create({
        id: this.deps.ids.next(),
        providerId: cmd.providerId,
        externalTransactionId: cmd.externalTransactionId,
        idempotencyKey: cmd.idempotencyKey,
        payloadHash,
        walletId: cmd.walletId,
        playerId: cmd.playerId,
        roundId: cmd.roundId,
        gameId: cmd.gameId,
        kind: cmd.kind,
        money: cmd.money,
        referenceExternalTransactionId: cmd.referenceExternalTransactionId,
        createdAt: now,
      });

      const reference = tx.referenceExternalTransactionId
        ? await scope.transactions.findByExternalId(tx.providerId, tx.referenceExternalTransactionId)
        : undefined;
      const referenceAlreadyReversed = reference ? await scope.transactions.isReversed(reference.id) : false;

      const expectedWalletVersion = wallet.version;
      const previousStatus = tx.status;
      const outcome = settleWagerTransaction({
        transaction: tx,
        wallet,
        reference,
        referenceAlreadyReversed,
        retry: this.deps.retryPolicy.first(now),
        ledgerEntryId: this.deps.ids.next(),
        at: now,
      });

      await this.deps.recorder.record(scope, {
        tx,
        wallet,
        expectedWalletVersion,
        outcome,
        isNew: true,
        previousStatus,
        ctx,
        at: now,
      });

      return { result: toWagerResult(tx, false), duplicateMessage: false, decided: true, kind: cmd.kind };
    });
  }

  /** Inbox hit: the effects of this exact message are already committed. */
  private async duplicateDelivery(
    scope: TransactionScope,
    cmd: WagerCommand,
    inbox: NonNullable<ExecutionContext["inbox"]>,
  ): Promise<Attempt> {
    const recorded = await scope.inbox.find(inbox.consumerName, inbox.messageId);
    if (recorded && !recorded.matchesPayload(inbox.payloadHash)) {
      throw new InboxPayloadConflictError(inbox.messageId);
    }
    const stored = await scope.transactions.findByIdempotencyKey(cmd.idempotencyKey);
    const result = stored
      ? toWagerResult(stored, true)
      : {
          transactionId: null,
          status: WagerTransactionStatus.Rejected,
          balance: null,
          failureCode: FailureCode.WalletNotFound,
          idempotentReplay: true,
        };
    return { result, duplicateMessage: true, decided: false, kind: cmd.kind };
  }

  private inboxRecord(inbox: NonNullable<ExecutionContext["inbox"]>, now: Date): InboxMessage {
    const message = InboxMessage.receive({
      messageId: inbox.messageId,
      consumerName: inbox.consumerName,
      payloadHash: inbox.payloadHash,
      receivedAt: now,
    });
    // Effects and inbox commit together, so "received" and "processed" coincide.
    message.markProcessed(now);
    return message;
  }

  private observe(cmd: WagerCommand, ctx: ExecutionContext, attempt: Attempt): void {
    const { result } = attempt;
    if (attempt.decided) {
      this.deps.metrics.transactionDecided({
        source: ctx.source,
        kind: attempt.kind,
        status: result.status,
        failureCode: result.failureCode ?? undefined,
      });
      if (result.status === WagerTransactionStatus.PendingReference) {
        this.deps.metrics.pendingReference("parked");
      }
    } else {
      this.deps.metrics.duplicateDetected({
        source: ctx.source,
        layer: attempt.duplicateMessage ? "inbox" : "idempotency_key",
      });
    }
    this.deps.logger.info(attempt.decided ? "wager transaction decided" : "wager transaction replayed", {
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
}
