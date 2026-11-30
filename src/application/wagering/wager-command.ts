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
  requestId: string;
  correlationId: string;
  causationId?: string | undefined;
  inbox?:
    | {
        consumerName: string;
        messageId: string;
        payloadHash: string;
        legacyPayloadHash?: string | undefined;
      }
    | undefined;
}

export interface WagerResult {
  transactionId: string | null;
  status: WagerTransactionStatus;
  balance: MoneyProps | null;
  failureCode: FailureCode | null;
  idempotentReplay: boolean;
}

export interface WagerOutcome {
  result: WagerResult;
  duplicateMessage: boolean;
}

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

export function replayOrConflict(existing: WagerTransaction, payloadHash: string): WagerResult {
  if (!existing.matchesPayload(payloadHash)) {
    throw new IdempotencyConflictError(existing.idempotencyKey);
  }
  return toWagerResult(existing, true);
}
