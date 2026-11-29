import { describe, expect, test } from "bun:test";
import { LedgerDirection } from "../../src/domain/ledger/wallet-ledger-entry";
import { InboxMessage } from "../../src/domain/messaging/inbox-message";
import { OutboxMessage } from "../../src/domain/messaging/outbox-message";
import { Money } from "../../src/domain/money/money";
import {
  DomainInvariantError,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from "../../src/domain/shared/domain-error";
import { WalletBalanceChanged, WagerTransactionProcessed } from "../../src/domain/wagering/events";
import { FailureCode } from "../../src/domain/wagering/failure-code";
import { ReferenceRetryPolicy } from "../../src/domain/wagering/reference-retry-policy";
import {
  WagerTransaction,
  WagerTransactionKind as K,
  WagerTransactionStatus as S,
} from "../../src/domain/wagering/wager-transaction";
import { AT, brl, newTx, storedTx, wallet } from "../support/domain-fixtures";

describe("WagerTransaction.create", () => {
  test("is born PENDING", () => {
    const tx = newTx(K.Bet);
    expect(tx.status).toBe(S.Pending);
    expect(tx.isTerminal()).toBe(false);
  });

  test("OPENING cannot be created through the external factory", () => {
    expect(() => newTx(K.Opening)).toThrow(InvalidWagerTransactionError);
  });

  test.each([K.Refund, K.Rollback])("%s requires a reference", (kind) => {
    expect(() => newTx(kind)).toThrow(InvalidWagerTransactionError);
    expect(newTx(kind, { reference: "bet-1" }).requiresReference()).toBe(true);
  });

  test("BET does not accept a reference", () => {
    expect(() => newTx(K.Bet, { reference: "x" })).toThrow(InvalidWagerTransactionError);
  });

  test("only LOSS may carry a zero amount", () => {
    expect(newTx(K.Loss, { amount: "0.00" }).money.isZero()).toBe(true);
    expect(() => newTx(K.Bet, { amount: "0.00" })).toThrow(InvalidWagerTransactionError);
    expect(() => newTx(K.Win, { amount: "0.00" })).toThrow(InvalidWagerTransactionError);
  });

  test("the reserved internal provider is refused", () => {
    expect(() => newTx(K.Bet, { providerId: "internal" })).toThrow(InvalidWagerTransactionError);
  });

  test("a transaction cannot reference itself", () => {
    expect(() => newTx(K.Refund, { externalTransactionId: "same", reference: "same" })).toThrow(
      InvalidWagerTransactionError,
    );
  });
});

describe("WagerTransaction transitions", () => {
  test.each([S.Processed, S.Rejected, S.Failed])("%s is terminal and cannot transition again", (status) => {
    const tx = storedTx(K.Bet, status);
    expect(tx.isTerminal()).toBe(true);
    expect(() => tx.markProcessed(undefined, AT, brl("1.00"))).toThrow(InvalidTransactionStateError);
    expect(() => tx.reject(FailureCode.InsufficientFunds, AT)).toThrow(InvalidTransactionStateError);
    expect(() => tx.fail(FailureCode.ProcessingRetriesExhausted, AT)).toThrow(InvalidTransactionStateError);
  });

  test("PENDING_REFERENCE only from PENDING, rescheduling only from PENDING_REFERENCE", () => {
    const tx = newTx(K.Refund, { reference: "bet" });
    expect(() => tx.scheduleReferenceRetry(AT, AT)).toThrow(InvalidTransactionStateError);
    tx.markPendingReference(brl("1.00"), AT, AT);
    expect(() => tx.markPendingReference(brl("1.00"), AT, AT)).toThrow(InvalidTransactionStateError);
    tx.scheduleReferenceRetry(AT, AT);
    expect(tx.referenceAttempts).toBe(1);
    tx.markProcessed("ref-id", AT, brl("2.00"));
    expect(tx.status).toBe(S.Processed);
  });

  test("reject only takes business codes, fail only infrastructure codes", () => {
    expect(() => newTx(K.Bet).reject(FailureCode.ProcessingRetriesExhausted, AT)).toThrow(DomainInvariantError);
    expect(() => newTx(K.Bet).fail(FailureCode.InsufficientFunds, AT)).toThrow(DomainInvariantError);
  });

  test("matchesPayload compares the stored hash", () => {
    const tx = newTx(K.Bet);
    expect(tx.matchesPayload("a".repeat(64))).toBe(true);
    expect(tx.matchesPayload("c".repeat(64))).toBe(false);
  });

  test("ledger direction per kind", () => {
    expect(newTx(K.Bet).ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(newTx(K.Win).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(newTx(K.Refund, { reference: "b" }).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    const rollback = newTx(K.Rollback, { reference: "b" });
    expect(rollback.ledgerDirectionFor(storedTx(K.Bet, S.Processed))).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(storedTx(K.Win, S.Processed))).toBe(LedgerDirection.Debit);
    expect(() => newTx(K.Loss).ledgerDirectionFor()).toThrow(DomainInvariantError);
  });

  test("OPENING factory creates an internal processed credit", () => {
    const tx = WagerTransaction.opening({ id: "t", walletId: "w", playerId: "p", money: brl("5.00"), payloadHash: "0".repeat(64), at: AT });
    expect(tx.kind).toBe(K.Opening);
    expect(tx.status).toBe(S.Processed);
    expect(tx.providerId).toBe("internal");
  });
});

describe("ReferenceRetryPolicy", () => {
  const policy = new ReferenceRetryPolicy({ baseDelayMs: 1000, maxDelayMs: 8000, maxAttempts: 4, ttlMs: 60_000 });

  test("grows exponentially and caps", () => {
    expect([0, 1, 2, 3, 4, 10].map((n) => policy.delayFor(n))).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
  });

  test("is exhausted by attempts or TTL", () => {
    expect(policy.next(2, AT, AT).exhausted).toBe(false);
    expect(policy.next(3, AT, AT).exhausted).toBe(true);
    expect(policy.next(0, AT, new Date(AT.getTime() + 60_000)).exhausted).toBe(true);
  });
});

describe("Inbox / Outbox", () => {
  test("inbox message can be marked processed once", () => {
    const msg = InboxMessage.receive({ messageId: "m", consumerName: "c", payloadHash: "h", receivedAt: AT });
    expect(msg.isProcessed()).toBe(false);
    msg.markProcessed(AT);
    expect(msg.isProcessed()).toBe(true);
    expect(() => msg.markProcessed(AT)).toThrow(InvalidTransactionStateError);
  });

  test("outbox message carries the serialized envelope and backs off on retry", () => {
    const w = wallet("100.00");
    const entry = w.debit({ ledgerEntryId: "le", transactionId: "tx", money: brl("1.00"), at: AT });
    const event = WalletBalanceChanged.from(w, entry, { eventId: "evt-1", correlationId: "corr", occurredAt: AT });
    const msg = OutboxMessage.enqueue(event);
    expect(msg.id).toBe("evt-1");
    expect(msg.payload).toMatchObject({
      eventId: "evt-1",
      eventType: "WalletBalanceChanged",
      version: 1,
      occurredAt: AT.toISOString(),
      data: { money: { amount: "1.00", currency: "BRL" }, walletVersion: 2 },
    });
    expect(msg.isDue(AT)).toBe(true);

    msg.scheduleRetry(AT, { baseDelayMs: 1000, maxDelayMs: 4000 });
    expect(msg.attempts).toBe(1);
    expect(msg.nextAttemptAt?.getTime()).toBe(AT.getTime() + 1000);
    expect(msg.isDue(AT)).toBe(false);
    msg.scheduleRetry(AT, { baseDelayMs: 1000, maxDelayMs: 4000 });
    msg.scheduleRetry(AT, { baseDelayMs: 1000, maxDelayMs: 4000 });
    expect(msg.nextAttemptAt?.getTime()).toBe(AT.getTime() + 4000);

    msg.markPublished(AT);
    expect(msg.isPending()).toBe(false);
    expect(() => msg.markPublished(AT)).toThrow(InvalidTransactionStateError);
  });

  test("event data is JSON-stable: money as decimal strings, never Money instances", () => {
    const tx = newTx(K.Bet, { amount: "12.30" });
    tx.markProcessed(undefined, AT, Money.from({ amount: "87.70", currency: "BRL" }));
    const json = WagerTransactionProcessed.from(tx, { eventId: "e", correlationId: "c", occurredAt: AT }).toJSON();
    expect(json.data.money).toEqual({ amount: "12.30", currency: "BRL" });
    expect(json.data.balanceAfter).toEqual({ amount: "87.70", currency: "BRL" });
    expect(json.data.referenceTransactionId).toBeNull();
  });
});
