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
  correlationId: string;
  causationId?: string | undefined;
  /** Present for queue deliveries: dedup record written in the same SQL transaction. */
  inbox?: { consumerName: string; messageId: string; payloadHash: string } | undefined;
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
