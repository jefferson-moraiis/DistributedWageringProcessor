import { describe, expect, test } from "bun:test";
import { LedgerDirection } from "../../src/domain/ledger/wallet-ledger-entry";
import { FailureCode } from "../../src/domain/wagering/failure-code";
import { settleWagerTransaction, SettlementInput } from "../../src/domain/wagering/wager-settlement";
import {
  WagerTransaction,
  WagerTransactionKind as K,
  WagerTransactionStatus as S,
} from "../../src/domain/wagering/wager-transaction";
import { Wallet } from "../../src/domain/wallet/wallet";
import { AT, newTx, retry, storedTx, wallet } from "../support/domain-fixtures";

function settle(
  tx: WagerTransaction,
  w: Wallet,
  opts: Partial<Pick<SettlementInput, "reference" | "referenceAlreadyReversed" | "retry">> = {},
) {
  return settleWagerTransaction({
    transaction: tx,
    wallet: w,
    reference: opts.reference,
    referenceAlreadyReversed: opts.referenceAlreadyReversed ?? false,
    retry: opts.retry ?? retry(),
    ledgerEntryId: "le-1",
    at: AT,
  });
}

describe("BET", () => {
  test("debits the wallet and produces one DEBIT entry", () => {
    const w = wallet("100.00");
    const tx = newTx(K.Bet, { amount: "25.00" });
    const outcome = settle(tx, w);
    expect(outcome.type).toBe("processed");
    if (outcome.type !== "processed") throw new Error();
    expect(outcome.ledgerEntry?.direction).toBe(LedgerDirection.Debit);
    expect(w.balance.amount).toBe("75.00");
    expect(w.version).toBe(2);
    expect(tx.status).toBe(S.Processed);
    expect(tx.observedBalance?.amount).toBe("75.00");
  });

  test("is rejected with INSUFFICIENT_FUNDS without touching the balance", () => {
    const w = wallet("20.00");
    const tx = newTx(K.Bet, { amount: "80.00" });
    expect(settle(tx, w)).toEqual({ type: "rejected", code: FailureCode.InsufficientFunds });
    expect(w.balance.amount).toBe("20.00");
    expect(w.version).toBe(1);
    expect(tx.status).toBe(S.Rejected);
    expect(tx.observedBalance?.amount).toBe("20.00");
  });

  test("currency conflict is a business rejection", () => {
    const w = wallet("100.00");
    const tx = newTx(K.Bet, { currency: "USD" });
    expect(settle(tx, w)).toEqual({ type: "rejected", code: FailureCode.CurrencyMismatch });
    expect(w.version).toBe(1);
  });

  test("a player that does not own the wallet is rejected", () => {
    const tx = newTx(K.Bet, { playerId: "someone-else" });
    expect(settle(tx, wallet())).toEqual({ type: "rejected", code: FailureCode.PlayerWalletMismatch });
  });
});

describe("WIN", () => {
  test("credits without a reference", () => {
    const w = wallet("10.00");
    const outcome = settle(newTx(K.Win, { amount: "50.00" }), w);
    expect(outcome.type).toBe("processed");
    expect(w.balance.amount).toBe("60.00");
  });

  test("may reference the BET of the same round", () => {
    const bet = storedTx(K.Bet, S.Processed);
    const tx = newTx(K.Win, { reference: bet.externalTransactionId, amount: "30.00" });
    const w = wallet("90.00");
    expect(settle(tx, w, { reference: bet }).type).toBe("processed");
    expect(tx.referenceTransactionId).toBe(bet.id);
    expect(w.balance.amount).toBe("120.00");
  });

  test("referencing a BET of another round is rejected", () => {
    const bet = storedTx(K.Bet, S.Processed, { roundId: "round-other" });
    const tx = newTx(K.Win, { reference: bet.externalTransactionId });
    expect(settle(tx, wallet(), { reference: bet })).toEqual({ type: "rejected", code: FailureCode.ReferenceMismatch });
  });

  test("waits when the referenced BET has not arrived", () => {
    const tx = newTx(K.Win, { reference: "bet-not-yet" });
    expect(settle(tx, wallet()).type).toBe("pending_reference");
    expect(tx.status).toBe(S.PendingReference);
  });
});

describe("LOSS", () => {
  test("is processed without moving the balance or creating a ledger entry", () => {
    const w = wallet("100.00");
    const tx = newTx(K.Loss, { amount: "0.00" });
    expect(settle(tx, w)).toEqual({ type: "processed", ledgerEntry: null });
    expect(w.balance.amount).toBe("100.00");
    expect(w.version).toBe(1);
    expect(tx.status).toBe(S.Processed);
    expect(tx.affectsBalance()).toBe(false);
  });
});

describe("REFUND", () => {
  test("credits the amount of a PROCESSED BET", () => {
    const bet = storedTx(K.Bet, S.Processed, { amount: "25.00" });
    const tx = newTx(K.Refund, { reference: bet.externalTransactionId, amount: "25.00" });
    const w = wallet("75.00");
    const outcome = settle(tx, w, { reference: bet });
    expect(outcome.type).toBe("processed");
    if (outcome.type !== "processed") throw new Error();
    expect(outcome.ledgerEntry?.direction).toBe(LedgerDirection.Credit);
    expect(w.balance.amount).toBe("100.00");
  });

  test("only a BET can be refunded", () => {
    const win = storedTx(K.Win, S.Processed);
    const tx = newTx(K.Refund, { reference: win.externalTransactionId });
    expect(settle(tx, wallet(), { reference: win })).toEqual({ type: "rejected", code: FailureCode.InvalidReferenceKind });
  });

  test("a BET can be refunded only once", () => {
    const bet = storedTx(K.Bet, S.Processed);
    const tx = newTx(K.Refund, { reference: bet.externalTransactionId });
    expect(settle(tx, wallet(), { reference: bet, referenceAlreadyReversed: true })).toEqual({
      type: "rejected",
      code: FailureCode.ReferenceAlreadyReversed,
    });
  });

  test("partial refunds are rejected", () => {
    const bet = storedTx(K.Bet, S.Processed, { amount: "25.00" });
    const tx = newTx(K.Refund, { reference: bet.externalTransactionId, amount: "10.00" });
    expect(settle(tx, wallet(), { reference: bet })).toEqual({ type: "rejected", code: FailureCode.ReversalAmountMismatch });
  });

  test("a REJECTED BET cannot be refunded", () => {
    const bet = storedTx(K.Bet, S.Rejected);
    const tx = newTx(K.Refund, { reference: bet.externalTransactionId });
    expect(settle(tx, wallet(), { reference: bet })).toEqual({ type: "rejected", code: FailureCode.ReferenceNotProcessed });
  });

  test("reference from another player/wallet is rejected", () => {
    const bet = storedTx(K.Bet, S.Processed, { playerId: "player-2", walletId: "wallet-2" });
    const tx = newTx(K.Refund, { reference: bet.externalTransactionId });
    expect(settle(tx, wallet(), { reference: bet })).toEqual({ type: "rejected", code: FailureCode.ReferenceMismatch });
  });

  test("missing reference parks the transaction, then rejects with REFERENCE_NOT_FOUND once exhausted", () => {
    const tx = newTx(K.Refund, { reference: "bet-404" });
    const w = wallet("50.00");
    expect(settle(tx, w).type).toBe("pending_reference");
    expect(tx.status).toBe(S.PendingReference);
    expect(tx.nextReferenceAttemptAt).toBeDefined();

    expect(settle(tx, w).type).toBe("pending_reference");
    expect(tx.referenceAttempts).toBe(1);

    expect(settle(tx, w, { retry: retry(true) })).toEqual({ type: "rejected", code: FailureCode.ReferenceNotFound });
    expect(tx.status).toBe(S.Rejected);
    expect(w.version).toBe(1);
  });

  test("a reference that is itself still pending keeps the transaction waiting", () => {
    const parked = storedTx(K.Bet, S.PendingReference);
    const tx = newTx(K.Refund, { reference: parked.externalTransactionId });
    expect(settle(tx, wallet(), { reference: parked }).type).toBe("pending_reference");
  });
});

describe("ROLLBACK", () => {
  test("of a BET credits it back", () => {
    const bet = storedTx(K.Bet, S.Processed, { amount: "40.00" });
    const tx = newTx(K.Rollback, { reference: bet.externalTransactionId, amount: "40.00" });
    const w = wallet("60.00");
    const outcome = settle(tx, w, { reference: bet });
    if (outcome.type !== "processed") throw new Error(outcome.type);
    expect(outcome.ledgerEntry?.direction).toBe(LedgerDirection.Credit);
    expect(w.balance.amount).toBe("100.00");
  });

  test("of a WIN debits it back", () => {
    const win = storedTx(K.Win, S.Processed, { amount: "40.00" });
    const tx = newTx(K.Rollback, { reference: win.externalTransactionId, amount: "40.00" });
    const w = wallet("100.00");
    const outcome = settle(tx, w, { reference: win });
    if (outcome.type !== "processed") throw new Error(outcome.type);
    expect(outcome.ledgerEntry?.direction).toBe(LedgerDirection.Debit);
    expect(w.balance.amount).toBe("60.00");
  });

  test("of a REFUND debits it back", () => {
    const refund = storedTx(K.Refund, S.Processed, { amount: "10.00", reference: "bet-x" });
    const tx = newTx(K.Rollback, { reference: refund.externalTransactionId, amount: "10.00" });
    const w = wallet("15.00");
    expect(settle(tx, w, { reference: refund }).type).toBe("processed");
    expect(w.balance.amount).toBe("5.00");
  });

  test("that would make the balance negative is rejected with a code distinct from a BET without funds", () => {
    const win = storedTx(K.Win, S.Processed, { amount: "40.00" });
    const tx = newTx(K.Rollback, { reference: win.externalTransactionId, amount: "40.00" });
    const w = wallet("10.00");
    expect(settle(tx, w, { reference: win })).toEqual({ type: "rejected", code: FailureCode.ReversalInsufficientFunds });
    expect(FailureCode.ReversalInsufficientFunds).not.toBe(FailureCode.InsufficientFunds);
    expect(w.balance.amount).toBe("10.00");
    expect(tx.status).toBe(S.Rejected);
  });

  test.each([K.Loss, K.Rollback])("cannot reference a %s", (kind) => {
    const ref = storedTx(kind, S.Processed, kind === K.Rollback ? { reference: "x" } : {});
    const tx = newTx(K.Rollback, { reference: ref.externalTransactionId });
    expect(settle(tx, wallet(), { reference: ref })).toEqual({ type: "rejected", code: FailureCode.InvalidReferenceKind });
  });

  test("can reverse a reference only once", () => {
    const bet = storedTx(K.Bet, S.Processed);
    const tx = newTx(K.Rollback, { reference: bet.externalTransactionId });
    expect(settle(tx, wallet(), { reference: bet, referenceAlreadyReversed: true })).toEqual({
      type: "rejected",
      code: FailureCode.ReferenceAlreadyReversed,
    });
  });
});

describe("settlement guards", () => {
  test("refuses terminal transactions and foreign wallets (programming errors)", () => {
    const tx = newTx(K.Bet);
    settle(tx, wallet());
    expect(() => settle(tx, wallet())).toThrow();
    expect(() => settle(newTx(K.Bet, { walletId: "other" }), wallet())).toThrow();
  });
});
