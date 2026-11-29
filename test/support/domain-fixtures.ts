import { Money } from "../../src/domain/money/money";
import { ReferenceRetryDecision } from "../../src/domain/wagering/reference-retry-policy";
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionState,
  WagerTransactionStatus,
} from "../../src/domain/wagering/wager-transaction";
import { Wallet } from "../../src/domain/wallet/wallet";

export const AT = new Date("2026-07-29T15:00:00.000Z");
export const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

let seq = 0;
export const nextId = (prefix = "id") => `${prefix}-${++seq}`;

export function wallet(balance = "100.00", overrides: Partial<{ id: string; playerId: string; currency: string; version: number }> = {}) {
  const currency = overrides.currency ?? "BRL";
  return Wallet.rehydrate({
    id: overrides.id ?? "wallet-1",
    playerId: overrides.playerId ?? "player-1",
    currency,
    balance: Money.from({ amount: balance, currency }),
    version: overrides.version ?? 1,
    createdAt: AT,
    updatedAt: AT,
  });
}

export interface TxOverrides {
  externalTransactionId?: string;
  amount?: string;
  currency?: string;
  reference?: string;
  playerId?: string;
  walletId?: string;
  roundId?: string;
  providerId?: string;
}

export function newTx(kind: WagerTransactionKind, o: TxOverrides = {}): WagerTransaction {
  const ext = o.externalTransactionId ?? nextId("ext");
  return WagerTransaction.create({
    id: nextId("tx"),
    providerId: o.providerId ?? "provider-a",
    externalTransactionId: ext,
    idempotencyKey: `${o.providerId ?? "provider-a"}:${ext}`,
    payloadHash: "a".repeat(64),
    walletId: o.walletId ?? "wallet-1",
    playerId: o.playerId ?? "player-1",
    roundId: o.roundId ?? "round-1",
    gameId: "fortune-chimp",
    kind,
    money: Money.from({ amount: o.amount ?? "10.00", currency: o.currency ?? "BRL" }),
    referenceExternalTransactionId: o.reference,
    createdAt: AT,
  });
}

/** A persisted transaction in an arbitrary status (as the repository would return it). */
export function storedTx(
  kind: WagerTransactionKind,
  status: WagerTransactionStatus,
  o: TxOverrides = {},
): WagerTransaction {
  const ext = o.externalTransactionId ?? nextId("ext");
  const state: WagerTransactionState = {
    id: nextId("tx"),
    providerId: o.providerId ?? "provider-a",
    externalTransactionId: ext,
    idempotencyKey: `provider-a:${ext}`,
    payloadHash: "b".repeat(64),
    walletId: o.walletId ?? "wallet-1",
    playerId: o.playerId ?? "player-1",
    roundId: o.roundId ?? "round-1",
    gameId: "fortune-chimp",
    kind,
    money: Money.from({ amount: o.amount ?? "10.00", currency: o.currency ?? "BRL" }),
    referenceExternalTransactionId: o.reference,
    createdAt: AT,
    status,
    processedAt: status === WagerTransactionStatus.Processed ? AT : undefined,
    referenceAttempts: 0,
    updatedAt: AT,
  };
  return WagerTransaction.rehydrate(state);
}

export const retry = (exhausted = false): ReferenceRetryDecision => ({
  exhausted,
  nextAttemptAt: new Date(AT.getTime() + 1_000),
});
