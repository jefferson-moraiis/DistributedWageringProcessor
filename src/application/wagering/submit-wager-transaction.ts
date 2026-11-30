import { InboxMessage } from "../../domain/messaging/inbox-message";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransactionRejected } from "../../domain/wagering/events";
import { FailureCode } from "../../domain/wagering/failure-code";
import { ReferenceRetryPolicy } from "../../domain/wagering/reference-retry-policy";
import { UnknownWalletRejection } from "../../domain/wagering/unknown-wallet-rejection";
import { WagerTransactionStatus } from "../../domain/wagering/wager-transaction";
import { ExternalTransactionConflictError, IdempotencyConflictError, InboxPayloadConflictError } from "../errors";
import { Clock, IdGenerator, Logger, Metrics, TransactionScope, UnitOfWork } from "../ports";
import { retryOnConcurrencyConflict } from "../retry";
import {
  computeWagerPayloadHash,
  eventContextFor,
  ExecutionContext,
  newWagerTransaction,
  replayOrConflict,
  toWagerResult,
  WagerCommand,
  WagerOutcome,
  WagerResult,
} from "./wager-command";
import { WagerDecider } from "./wager-decider";
import { WagerIntake } from "./wager-intake";
import { ObservedAttempt, WagerOutcomeObserver } from "./wager-outcome-observer";

/** Entry point shared by HTTP, SQS and the stalled-transaction worker. */
export interface SubmitWagerTransaction {
  execute(cmd: WagerCommand, ctx: ExecutionContext): Promise<WagerOutcome>;
}

export interface SubmitWagerDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  intake: WagerIntake;
  retryPolicy: ReferenceRetryPolicy;
  decider: WagerDecider;
  metrics: Metrics;
  logger: Logger;
}

type InboxContext = NonNullable<ExecutionContext["inbox"]>;

/**
 * Single entry point for BET / WIN / LOSS / REFUND / ROLLBACK.
 *
 * Step 1, intake (own commit, HTTP only): the transaction is stored as
 * PENDING, so an interrupted request is never invisible. Queue deliveries
 * skip it: the message is their durable record until it is acked.
 *
 * Step 2, settlement (one SQL transaction per attempt):
 *   1. inbox insert (queue only)       -> duplicate delivery stops here
 *   2. SELECT wallet FOR NO KEY UPDATE -> per-wallet serialization point
 *   3. idempotency lookup              -> replay, conflict, or the PENDING row to apply
 *   4. settle (pure domain)            -> processed / rejected / pending reference
 *   5. tx row + wallet + ledger + outbox, then COMMIT
 *
 * Lost races (unique violation, deadlock, version check) are retried from
 * scratch; the retry sees the winner's commit and turns into a replay, so no
 * retry can duplicate an effect.
 */
export class SubmitWagerTransactionUseCase implements SubmitWagerTransaction {
  private readonly observer: WagerOutcomeObserver;

  constructor(private readonly deps: SubmitWagerDeps) {
    this.observer = new WagerOutcomeObserver(deps.metrics, deps.logger);
  }

  async execute(cmd: WagerCommand, ctx: ExecutionContext): Promise<WagerOutcome> {
    const started = performance.now();
    const payloadHash = computeWagerPayloadHash(cmd);
    try {
      // HTTP has no durable record of the request but this one. A queue
      // delivery does — the message itself, until it is acked — so it skips
      // the separate intake and creates its row in the settlement, together
      // with its inbox receipt: nothing becomes recoverable without being
      // accepted by the receipt (SOL-01). The redelivery is its recovery.
      if (!ctx.inbox) await this.deps.intake.register(cmd, payloadHash, ctx);
      const attempt = await retryOnConcurrencyConflict(() => this.settle(cmd, payloadHash, ctx), {
        operation: "submit_wager_transaction",
        maxAttempts: 5,
        metrics: this.deps.metrics,
      });
      this.observer.succeeded(cmd, ctx, attempt);
      return { result: attempt.result, duplicateMessage: attempt.duplicateMessage };
    } catch (error) {
      if (error instanceof IdempotencyConflictError || error instanceof ExternalTransactionConflictError) {
        this.observer.idempotencyConflict(cmd, ctx, error);
      }
      throw error;
    } finally {
      this.observer.duration(ctx, (performance.now() - started) / 1000);
    }
  }

  private settle(cmd: WagerCommand, payloadHash: string, ctx: ExecutionContext): Promise<ObservedAttempt> {
    return this.deps.uow.run(async (scope) => {
      const now = this.deps.clock.now();

      if (ctx.inbox && !(await scope.inbox.tryInsert(this.inboxRecord(ctx.inbox, now)))) {
        return this.duplicateDelivery(scope, cmd, ctx.inbox);
      }

      // Serialization point. Every writer of this wallet waits here until the
      // current holder commits; READ COMMITTED then gives us its result.
      const wallet = await scope.wallets.lockById(cmd.walletId);

      let stored = await scope.transactions.findByIdempotencyKey(cmd.idempotencyKey);
      if (!stored) {
        // A key already decided as WALLET_NOT_FOUND replays that decision (IDEM-01).
        const rejected = await scope.rejections.findByIdempotencyKey(cmd.idempotencyKey);
        if (rejected) return this.rejectionReplay(rejected, payloadHash);
        const sameOperation = await scope.transactions.findByExternalId(cmd.providerId, cmd.externalTransactionId);
        if (sameOperation && sameOperation.idempotencyKey !== cmd.idempotencyKey) {
          throw new ExternalTransactionConflictError(cmd.providerId, cmd.externalTransactionId);
        }
        stored = sameOperation;
        if (!stored) {
          const rejectedOperation = await scope.rejections.findByExternalId(cmd.providerId, cmd.externalTransactionId);
          if (rejectedOperation && rejectedOperation.idempotencyKey === cmd.idempotencyKey) {
            return this.rejectionReplay(rejectedOperation, payloadHash);
          }
          if (rejectedOperation) throw new ExternalTransactionConflictError(cmd.providerId, cmd.externalTransactionId);
        }
      }
      if (stored && !stored.awaitsProcessing()) {
        return { result: replayOrConflict(stored, payloadHash), duplicateMessage: false, decided: false };
      }
      if (stored && !stored.matchesPayload(payloadHash)) {
        throw new IdempotencyConflictError(stored.idempotencyKey);
      }
      if (!wallet) {
        return this.rejectUnknownWallet(scope, cmd, payloadHash, ctx, now);
      }

      // Normally the PENDING row from intake; a fresh one only if the wallet
      // appeared between intake and now.
      const tx = stored ?? newWagerTransaction(cmd, { id: this.deps.ids.next(), payloadHash, requestId: ctx.requestId, createdAt: now });
      await this.deps.decider.decide(scope, { tx, wallet, retry: this.deps.retryPolicy.first(now), isNew: !stored, ctx, at: now });
      return { result: toWagerResult(tx, false), duplicateMessage: false, decided: true };
    });
  }

  /**
   * No wallet, so no WagerTransaction row (FK). The decision is recorded in
   * unknown_wallet_rejections, in the same SQL transaction as its event, so
   * it is made once per key: there is no wallet row to lock, so concurrent
   * identical requests are serialized by the unique index instead — the
   * loser's insert waits for the winner, finds its row and replays it.
   */
  private async rejectUnknownWallet(
    scope: TransactionScope,
    cmd: WagerCommand,
    payloadHash: string,
    ctx: ExecutionContext,
    now: Date,
  ): Promise<ObservedAttempt> {
    const rejection = UnknownWalletRejection.record({
      id: this.deps.ids.next(),
      providerId: cmd.providerId,
      externalTransactionId: cmd.externalTransactionId,
      idempotencyKey: cmd.idempotencyKey,
      payloadHash,
      walletId: cmd.walletId,
      playerId: cmd.playerId,
      kind: cmd.kind,
      requestId: ctx.requestId,
      createdAt: now,
    });
    if (!(await scope.rejections.insertIfAbsent(rejection))) {
      const winner = await scope.rejections.findByIdempotencyKey(cmd.idempotencyKey);
      if (winner) return this.rejectionReplay(winner, payloadHash);
      throw new ExternalTransactionConflictError(cmd.providerId, cmd.externalTransactionId);
    }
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
          eventContextFor(ctx, this.deps.ids.next(), now),
        ),
      ),
    ]);
    return { result: unknownWalletResult(false), duplicateMessage: false, decided: true };
  }

  private rejectionReplay(rejection: UnknownWalletRejection, payloadHash: string): ObservedAttempt {
    if (!rejection.matchesPayload(payloadHash)) throw new IdempotencyConflictError(rejection.idempotencyKey);
    return { result: unknownWalletResult(true), duplicateMessage: false, decided: false };
  }

  /** Inbox hit: the effects of this exact message are already committed. */
  private async duplicateDelivery(scope: TransactionScope, cmd: WagerCommand, inbox: InboxContext): Promise<ObservedAttempt> {
    const recorded = await scope.inbox.find(inbox.consumerName, inbox.messageId);
    const sameMessage =
      !recorded ||
      recorded.matchesPayload(inbox.payloadHash) ||
      (inbox.legacyPayloadHash !== undefined && recorded.matchesPayload(inbox.legacyPayloadHash));
    if (!sameMessage) {
      throw new InboxPayloadConflictError(inbox.messageId);
    }
    const stored = await scope.transactions.findByIdempotencyKey(cmd.idempotencyKey);
    // No row of either kind: a message decided before rejections were recorded.
    const result = stored ? toWagerResult(stored, true) : unknownWalletResult(true);
    return { result, duplicateMessage: true, decided: false };
  }

  private inboxRecord(inbox: InboxContext, now: Date): InboxMessage {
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
}

function unknownWalletResult(idempotentReplay: boolean): WagerResult {
  return {
    transactionId: null,
    status: WagerTransactionStatus.Rejected,
    balance: null,
    failureCode: FailureCode.WalletNotFound,
    idempotentReplay,
  };
}
