import { EventContext } from "../../domain/messaging/integration-event";
import { Money, MoneyProps } from "../../domain/money/money";
import { FailureCode } from "../../domain/wagering/failure-code";
import {
  ExternalWagerKind,
  WagerTransaction,
  WagerTransactionStatus,
} from "../../domain/wagering/wager-transaction";
import { sha256OfCanonicalJson } from "../canonical-json";
import { IdempotencyConflictError } from "../errors";
import { Source } from "../ports";

/** Validated input shared by the HTTP and SQS entry points. */
export interface WagerCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: ExternalWagerKind;
  money: Money;
  referenceExternalTransactionId?: string | undefined;
}

export interface ExecutionContext {
  source: Source;
  /**
   * End-to-end id of the request being served (HTTP X-Request-Id, SQS
   * messageId, or the original request's id when a worker resumes it). The
   * primary key of observability: it is in every log line, on the
   * transaction row and in every event it causes.
   */
  requestId: string;
  /** Caller-level chain id (X-Correlation-Id); defaults to the requestId. */
  correlationId: string;
  causationId?: string | undefined;
  /** Present for queue deliveries: dedup record written in the same SQL transaction. */
  inbox?:
    | {
        consumerName: string;
        messageId: string;
        payloadHash: string;
        /** Hash under the earlier receipt format, still accepted for receipts already stored. */
        legacyPayloadHash?: string | undefined;
      }
    | undefined;
}

export interface WagerResult {
  transactionId: string | null;
  status: WagerTransactionStatus;
  /** Balance observed when the transaction reached this status (replays return the original). */
  balance: MoneyProps | null;
  failureCode: FailureCode | null;
  idempotentReplay: boolean;
}

export interface WagerOutcome {
  result: WagerResult;
  /** The queue message had already been consumed (inbox hit): nothing was done. */
  duplicateMessage: boolean;
}

/**
 * payloadHash = SHA-256 (hex) of the canonical JSON (keys sorted, no
 * whitespace) of the business fields only. The Idempotency-Key header,
 * messageId, occurredAt and any transport metadata are excluded. The amount
 * is hashed in its normalized form ("25.5" and "25.50" are the same payload).
 */
export function computeWagerPayloadHash(cmd: WagerCommand): string {
  return sha256OfCanonicalJson({
    providerId: cmd.providerId,
    externalTransactionId: cmd.externalTransactionId,
    playerId: cmd.playerId,
    walletId: cmd.walletId,
    roundId: cmd.roundId,
    gameId: cmd.gameId,
    kind: cmd.kind,
    money: { amount: cmd.money.amount, currency: cmd.money.currency },
    referenceExternalTransactionId: cmd.referenceExternalTransactionId ?? null,
  });
}

/** A new transaction for `cmd`, born PENDING (the domain validates per-kind rules). */
export function newWagerTransaction(
  cmd: WagerCommand,
  props: { id: string; payloadHash: string; requestId: string; createdAt: Date },
): WagerTransaction {
  return WagerTransaction.create({
    id: props.id,
    providerId: cmd.providerId,
    externalTransactionId: cmd.externalTransactionId,
    idempotencyKey: cmd.idempotencyKey,
    payloadHash: props.payloadHash,
    walletId: cmd.walletId,
    playerId: cmd.playerId,
    roundId: cmd.roundId,
    gameId: cmd.gameId,
    kind: cmd.kind,
    money: cmd.money,
    referenceExternalTransactionId: cmd.referenceExternalTransactionId,
    createdAt: props.createdAt,
    requestId: props.requestId,
  });
}

/** The command a stored transaction was created from (to resume an interrupted one). */
export function commandOf(tx: WagerTransaction): WagerCommand {
  return {
    idempotencyKey: tx.idempotencyKey,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    playerId: tx.playerId,
    walletId: tx.walletId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind as ExternalWagerKind,
    money: tx.money,
    referenceExternalTransactionId: tx.referenceExternalTransactionId,
  };
}

/** Event metadata for something caused by the request in `ctx`. */
export function eventContextFor(ctx: ExecutionContext, eventId: string, occurredAt: Date): EventContext {
  return {
    eventId,
    requestId: ctx.requestId,
    correlationId: ctx.correlationId,
    causationId: ctx.causationId,
    occurredAt,
  };
}

export function toWagerResult(tx: WagerTransaction, idempotentReplay: boolean): WagerResult {
  return {
    transactionId: tx.id,
    status: tx.status,
    balance: tx.observedBalance?.toJSON() ?? null,
    failureCode: tx.failureCode ?? null,
    idempotentReplay,
  };
}

/**
 * Same key + same payload  => replay of the stored result.
 * Same key + other payload => conflict, never a replay.
 */
export function replayOrConflict(existing: WagerTransaction, payloadHash: string): WagerResult {
  if (!existing.matchesPayload(payloadHash)) {
    throw new IdempotencyConflictError(existing.idempotencyKey);
  }
  return toWagerResult(existing, true);
}
