import { describe, expect, test } from "bun:test";
import { IntegrityViolationError, TransientInfrastructureError, ValidationError } from "../../src/application/errors";
import { LedgerDirection, WalletLedgerEntry } from "../../src/domain/ledger/wallet-ledger-entry";
import { FailureCode, FAILURE_CODES } from "../../src/domain/wagering/failure-code";
import { settleWagerTransaction } from "../../src/domain/wagering/wager-settlement";
import { WagerTransactionKind as K, WagerTransactionStatus as S } from "../../src/domain/wagering/wager-transaction";
import { classifyFailure } from "../../src/interface/sqs/failure-classifier";
import { parseWagerMessage } from "../../src/interface/sqs/wager-message";
import { AT, brl, newTx, retry, wallet } from "../support/domain-fixtures";

/** One regression per audit finding fixed in the domain or in a transport adapter. */

const MAX = "999999999999999999.99";

describe("SOL-05: a credit past the persistable balance is a terminal business decision", () => {
  test("WIN of 0.01 on the maximum balance is REJECTED, balance and version untouched", () => {
    const w = wallet(MAX);
    const tx = newTx(K.Win, { amount: "0.01" });
    const outcome = settleWagerTransaction({
      transaction: tx,
      wallet: w,
      reference: undefined,
      referenceAlreadyReversed: false,
      retry: retry(),
      ledgerEntryId: "le-1",
      at: AT,
    });
    expect(outcome).toEqual({ type: "rejected", code: FailureCode.BalanceLimitExceeded });
    expect(tx.status).toBe(S.Rejected);
    expect(tx.observedBalance?.amount).toBe(MAX);
    expect(w.balance.amount).toBe(MAX);
    expect(w.version).toBe(1);
    expect(FAILURE_CODES[FailureCode.BalanceLimitExceeded]).toEqual({ category: "business", providerAction: "do-not-resend" });
  });

  test("a credit that still fits is applied", () => {
    const w = wallet("999999999999999999.98");
    const tx = newTx(K.Win, { amount: "0.01" });
    const outcome = settleWagerTransaction({
      transaction: tx,
      wallet: w,
      reference: undefined,
      referenceAlreadyReversed: false,
      retry: retry(),
      ledgerEntryId: "le-1",
      at: AT,
    });
    expect(outcome.type).toBe("processed");
    expect(w.balance.amount).toBe(MAX);
  });
});

describe("SOL-04: one policy for an integrity violation in every channel", () => {
  const budget = { maxAttempts: 5, retryBaseSeconds: 1, retryMaxSeconds: 60 };

  test("permanent: straight to the DLQ on the first delivery, no retry, not recorded as FAILED", () => {
    expect(classifyFailure(new IntegrityViolationError("check failed", "x_ck", "23514"), 1, budget)).toEqual({
      type: "dead-letter",
      reason: "INTEGRITY_VIOLATION",
      recordFailure: false,
    });
  });

  test("other permanent and transient errors keep their treatment", () => {
    expect(classifyFailure(new ValidationError("bad"), 1, budget)).toMatchObject({ type: "dead-letter", recordFailure: false });
    expect(classifyFailure(new TransientInfrastructureError("DATABASE_UNAVAILABLE", "down"), 1, budget)).toEqual({
      type: "retry",
      delaySeconds: 1,
      reason: "DATABASE_UNAVAILABLE",
    });
    expect(classifyFailure(new Error("boom"), 5, budget)).toEqual({ type: "dead-letter", reason: "RETRIES_EXHAUSTED", recordFailure: true });
  });
});

describe("A4-F06: every valid messageId yields a requestId that fits the column", () => {
  const body = (messageId: string, requestId?: string) =>
    JSON.stringify({
      messageId,
      type: "WagerTransactionRequested",
      occurredAt: "2026-07-29T15:00:00.000Z",
      ...(requestId ? { requestId } : {}),
      data: {
        providerId: "provider-a",
        externalTransactionId: "ext-1",
        idempotencyKey: "provider-a:ext-1",
        playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
        walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
        roundId: "round-1",
        gameId: "game-1",
        kind: "BET",
        money: { amount: "1.00", currency: "BRL" },
      },
    });

  test("messageId up to 128 characters is the requestId itself", () => {
    const id = "m".repeat(128);
    expect(parseWagerMessage(body(id), "c").ctx.requestId).toBe(id);
  });

  test("a longer messageId (up to 256) maps to a stable id of at most 128 characters", () => {
    const id = "m".repeat(256);
    const first = parseWagerMessage(body(id), "c").ctx.requestId;
    expect(first.length).toBeLessThanOrEqual(128);
    expect(parseWagerMessage(body(id), "c").ctx.requestId).toBe(first);
    expect(parseWagerMessage(body("n".repeat(256)), "c").ctx.requestId).not.toBe(first);
  });

  test("the producer's requestId wins", () => {
    expect(parseWagerMessage(body("m".repeat(256), "req-1"), "c").ctx.requestId).toBe("req-1");
  });
});

describe("SOL-07: a ledger entry cannot be changed through its Date", () => {
  test("mutating the Date given to, or read from, the entry does not change it", () => {
    const at = new Date(AT.getTime());
    const entry = WalletLedgerEntry.create({
      id: "le-1",
      walletId: "wallet-1",
      transactionId: "tx-1",
      direction: LedgerDirection.Credit,
      money: brl("1.00"),
      balanceBefore: brl("0.00"),
      balanceAfter: brl("1.00"),
      walletVersion: 1,
      createdAt: at,
    });
    at.setFullYear(2000);
    entry.createdAt.setFullYear(1999);
    expect(entry.createdAt.toISOString()).toBe(AT.toISOString());
  });
});

describe("A4-F03: money and payloads are dropped at any depth", () => {
  test("nested objects and arrays are redacted too", async () => {
    const { JsonLogger } = await import("../../src/infrastructure/observability/logger");
    const lines: string[] = [];
    new JsonLogger({}, "info", (l) => lines.push(l)).info("diagnostic", {
      detail: { amount: "12.34", walletId: "w-1", deeper: { balance: "99.99", nested: { password: "x" } } },
      items: [{ money: { amount: "1.00" }, id: "i-1" }],
      kept: "yes",
    });
    const record = JSON.parse(lines[0]!);
    expect(record).toMatchObject({ detail: { walletId: "w-1", deeper: { nested: {} } }, items: [{ id: "i-1" }], kept: "yes" });
    expect(lines[0]).not.toContain("12.34");
    expect(lines[0]).not.toContain("99.99");
    expect(lines[0]).not.toContain('"amount"');
    expect(lines[0]).not.toContain('"password"');
  });
});

describe("A4-F05: readiness answers with stable states, details only in the log", () => {
  test("a failing dependency is reported as down without its error text", async () => {
    const { ReadinessCheck } = await import("../../src/application/health/readiness");
    const logged: Record<string, unknown>[] = [];
    const logger = { debug() {}, info() {}, error() {}, warn: (_: string, f?: Record<string, unknown>) => void logged.push(f ?? {}) };
    const check = new ReadinessCheck(
      [
        { name: "postgres", check: async () => Promise.reject(new Error("password authentication failed for user app at 10.0.0.7")) },
        { name: "sqs", check: async () => undefined },
      ],
      logger,
    );
    const report = await check.run();
    expect(report.ready).toBe(false);
    expect(report.checks.postgres).toEqual({ status: "down", error: "unavailable" });
    expect(report.checks.sqs).toMatchObject({ status: "up" });
    expect(JSON.stringify(report)).not.toContain("10.0.0.7");
    expect(logged.some((f) => String(f.error).includes("password authentication failed"))).toBe(true);
  });
});

describe("FIN-01: the load generator builds amounts without floating point", () => {
  test("every amount is an exact 2-decimal string within the range, edges included", async () => {
    const { formatCents, randomAmount } = await import("../../scripts/load-amounts");
    expect(formatCents(100n)).toBe("1.00");
    expect(formatCents(599n)).toBe("5.99");
    expect(formatCents(5n)).toBe("0.05");
    expect(randomAmount(100n, 600n, () => 0)).toBe("1.00");
    expect(randomAmount(100n, 600n, () => 0.999999999)).toBe("6.00");
    for (let i = 0; i < 2_000; i++) {
      const amount = randomAmount(100n, 600n);
      expect(amount).toMatch(/^[1-6]\.\d{2}$/);
      expect(brl(amount).isPositive()).toBe(true);
    }
  });
});
