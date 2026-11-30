import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ExternalTransactionConflictError, IdempotencyConflictError } from "../../src/application/errors";
import { computeWagerPayloadHash, WagerCommand } from "../../src/application/wagering/wager-command";
import { Money } from "../../src/domain/money/money";
import { FailureCode } from "../../src/domain/wagering/failure-code";
import { UnitOfWork } from "../../src/application/ports";
import { SubmitWagerTransactionUseCase } from "../../src/application/wagering/submit-wager-transaction";
import { ReferenceRetryPolicy } from "../../src/domain/wagering/reference-retry-policy";
import { WagerTransactionStatus } from "../../src/domain/wagering/wager-transaction";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { assertGlobalLedgerInvariant, walletSnapshot } from "../support/db";
import {
  brl,
  Harness,
  httpCtx,
  interleavingUnitOfWork,
  metricValue,
  openWallet,
  startHarness,
  wager,
} from "../support/harness";

/** Use cases against the real schema (PostgreSQL in a container), no mocks. */
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await assertGlobalLedgerInvariant(h.ds);
  await h.close();
});

const submit = (cmd: Parameters<Harness["app"]["submitWager"]["execute"]>[0]) => h.app.submitWager.execute(cmd, httpCtx());

const submitterOver = (uow: UnitOfWork) =>
  new SubmitWagerTransactionUseCase({
    uow,
    clock: h.app.clock,
    ids: h.app.ids,
    intake: h.app.intake,
    retryPolicy: new ReferenceRetryPolicy(ReferenceRetryPolicy.defaults),
    decider: h.app.decider,
    metrics: h.metrics,
    logger: new JsonLogger({}, "error", () => {}),
  });

async function outboxEvents(aggregateIds: string[]): Promise<string[]> {
  const rows: { event_type: string }[] = await h.ds.query(
    `SELECT event_type FROM outbox_messages WHERE aggregate_id = ANY($1) ORDER BY seq`,
    [aggregateIds],
  );
  return rows.map((r) => r.event_type);
}

describe("wallet opening", () => {
  test("positive initial balance = OPENING transaction + CREDIT entry + event, in one transaction", async () => {
    const w = await openWallet(h.app, "1000.00");
    expect(await walletSnapshot(h.ds, w.id)).toEqual({ balance: "1000.00", version: 1, entries: 1, debits: 0, credits: 1 });
    const [opening] = await h.ds.query(`SELECT kind, status, provider_id FROM wager_transactions WHERE wallet_id = $1`, [w.id]);
    expect(opening).toEqual({ kind: "OPENING", status: "PROCESSED", provider_id: "internal" });
    // EVT-01: the OPENING is a processed transaction too, so both events go out, in the same commit.
    const [{ id: openingId }] = await h.ds.query(`SELECT id FROM wager_transactions WHERE wallet_id = $1`, [w.id]);
    expect(await outboxEvents([w.id, openingId])).toEqual(["WagerTransactionProcessed", "WalletBalanceChanged"]);
  });

  test("OBS-01: the OPENING counter moves only when an OPENING transaction exists", async () => {
    const opened = () => metricValue(h.metrics, "wagering_transactions_total", { kind: "OPENING", status: "PROCESSED" });
    const before = await opened();
    await openWallet(h.app, "0.00");
    expect(await opened()).toBe(before);
    await openWallet(h.app, "1.00");
    expect(await opened()).toBe(before + 1);
  });

  test("zero initial balance: no transaction, no entry", async () => {
    const w = await openWallet(h.app, "0.00");
    expect(await walletSnapshot(h.ds, w.id)).toEqual({ balance: "0.00", version: 1, entries: 0, debits: 0, credits: 0 });
  });

  test("a second wallet for the same player and currency is a conflict; another currency is fine", async () => {
    const w = await openWallet(h.app, "1.00");
    const again = h.app.createWallet.execute({ playerId: w.playerId, initialBalance: brl("5.00"), requestId: "c" });
    await expect(again).rejects.toMatchObject({ code: "WALLET_ALREADY_EXISTS" });
    const usd = await h.app.createWallet.execute({
      playerId: w.playerId,
      initialBalance: Money.from({ amount: "5.00", currency: "USD" }),
      requestId: "c",
    });
    expect(usd.currency).toBe("USD");
  });
});

describe("BET / WIN / LOSS / REFUND / ROLLBACK", () => {
  test("a full round: BET, WIN, then ROLLBACK of the WIN", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "25.00", { roundId: "r-1" });
    expect((await submit(bet)).result).toMatchObject({ status: "PROCESSED", balance: { amount: "75.00", currency: "BRL" } });

    const win = wager(w, "WIN", "60.00", { roundId: "r-1", referenceExternalTransactionId: bet.externalTransactionId });
    expect((await submit(win)).result).toMatchObject({ status: "PROCESSED", balance: { amount: "135.00" } });

    const rollback = wager(w, "ROLLBACK", "60.00", { roundId: "r-1", referenceExternalTransactionId: win.externalTransactionId });
    expect((await submit(rollback)).result).toMatchObject({ status: "PROCESSED", balance: { amount: "75.00" } });

    expect(await walletSnapshot(h.ds, w.id)).toEqual({ balance: "75.00", version: 4, entries: 4, debits: 2, credits: 2 });
  });

  test("LOSS is recorded and emits Processed, but moves no money and writes no entry", async () => {
    const w = await openWallet(h.app, "50.00");
    const bet = wager(w, "BET", "10.00");
    await submit(bet);
    const loss = wager(w, "LOSS", "0.00", { referenceExternalTransactionId: bet.externalTransactionId });
    const out = await submit(loss);
    expect(out.result).toMatchObject({ status: "PROCESSED", balance: { amount: "40.00" } });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "40.00", version: 2, entries: 2 });
    expect(await outboxEvents([out.result.transactionId!])).toEqual(["WagerTransactionProcessed"]);
  });

  test("REFUND reverses a BET once; a second REFUND or a ROLLBACK of it is rejected", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "30.00");
    await submit(bet);
    const ref = { referenceExternalTransactionId: bet.externalTransactionId };
    expect((await submit(wager(w, "REFUND", "30.00", ref))).result).toMatchObject({ status: "PROCESSED", balance: { amount: "100.00" } });
    expect((await submit(wager(w, "REFUND", "30.00", ref))).result).toMatchObject({
      status: "REJECTED",
      failureCode: FailureCode.ReferenceAlreadyReversed,
    });
    expect((await submit(wager(w, "ROLLBACK", "30.00", ref))).result.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
    expect((await submit(wager(w, "WIN", "50.00", ref))).result.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", entries: 3 });
  });

  test("reference rules: kind, amount, round, player", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "10.00", { roundId: "round-x" });
    const win = wager(w, "WIN", "15.00", { roundId: "round-x", referenceExternalTransactionId: bet.externalTransactionId });
    await submit(bet);
    await submit(win);
    const codeOf = async (cmd: ReturnType<typeof wager>) => (await submit(cmd)).result.failureCode;

    expect(await codeOf(wager(w, "REFUND", "15.00", { roundId: "round-x", referenceExternalTransactionId: win.externalTransactionId }))).toBe(
      FailureCode.InvalidReferenceKind,
    );
    expect(await codeOf(wager(w, "REFUND", "9.99", { roundId: "round-x", referenceExternalTransactionId: bet.externalTransactionId }))).toBe(
      FailureCode.ReversalAmountMismatch,
    );
    expect(await codeOf(wager(w, "REFUND", "10.00", { roundId: "other", referenceExternalTransactionId: bet.externalTransactionId }))).toBe(
      FailureCode.ReferenceMismatch,
    );
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "105.00", entries: 3 });
  });

  test("insufficient funds and reversal-insufficient-funds are distinct, auditable rejections", async () => {
    const w = await openWallet(h.app, "10.00");
    const bet = await submit(wager(w, "BET", "10.01"));
    expect(bet.result).toMatchObject({ status: "REJECTED", failureCode: FailureCode.InsufficientFunds, balance: { amount: "10.00" } });

    const win = wager(w, "WIN", "50.00");
    await submit(win);
    await submit(wager(w, "BET", "55.00")); // spends the WIN
    const rollback = await submit(wager(w, "ROLLBACK", "50.00", { referenceExternalTransactionId: win.externalTransactionId }));
    expect(rollback.result).toMatchObject({ status: "REJECTED", failureCode: FailureCode.ReversalInsufficientFunds });

    const [row] = await h.ds.query(`SELECT status, failure_code FROM wager_transactions WHERE id = $1`, [rollback.result.transactionId]);
    expect(row).toEqual({ status: "REJECTED", failure_code: "REVERSAL_INSUFFICIENT_FUNDS" });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "5.00", entries: 3 });
  });

  test("currency conflict and wrong player are rejected without effects", async () => {
    const w = await openWallet(h.app, "10.00");
    expect((await submit(wager(w, "BET", "1.00", { currency: "USD" }))).result.failureCode).toBe(FailureCode.CurrencyMismatch);
    expect((await submit(wager(w, "BET", "1.00", { playerId: Bun.randomUUIDv7() }))).result.failureCode).toBe(
      FailureCode.PlayerWalletMismatch,
    );
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "10.00", version: 1 });
  });

  test("unknown wallet: rejected with WALLET_NOT_FOUND, nothing persisted but the event", async () => {
    const ghost = { id: Bun.randomUUIDv7(), playerId: Bun.randomUUIDv7() };
    const cmd = wager(ghost, "BET", "1.00");
    const out = await submit(cmd);
    expect(out.result).toMatchObject({ transactionId: null, status: "REJECTED", failureCode: FailureCode.WalletNotFound });
    expect(await outboxEvents([`${cmd.providerId}:${cmd.externalTransactionId}`])).toEqual(["WagerTransactionRejected"]);
    expect(await h.ds.query(`SELECT 1 FROM wager_transactions WHERE idempotency_key = $1`, [cmd.idempotencyKey])).toEqual([]);
  });
});

describe("idempotency", () => {
  test("replay returns the original result and balance, without a second effect", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "40.00");
    const first = await submit(bet);
    await submit(wager(w, "BET", "10.00")); // balance moves on
    const replay = await submit(bet);
    expect(replay.result).toEqual({ ...first.result, idempotentReplay: true });
    expect(replay.result.balance).toEqual({ amount: "60.00", currency: "BRL" });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "50.00", debits: 2 });
    expect(await metricValue(h.metrics, "wagering_duplicates_total", { layer: "idempotency_key" })).toBeGreaterThanOrEqual(1);
  });

  test("a rejected transaction replays as the same rejection", async () => {
    const w = await openWallet(h.app, "1.00");
    const bet = wager(w, "BET", "2.00");
    const first = await submit(bet);
    await submit(wager(w, "WIN", "100.00")); // now it would be affordable
    expect((await submit(bet)).result).toEqual({ ...first.result, idempotentReplay: true });
  });

  test("same key with a different payload is a conflict, not a replay", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "10.00");
    await submit(bet);
    await expect(submit({ ...bet, money: brl("11.00") })).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(submit({ ...bet, roundId: "another-round" })).rejects.toBeInstanceOf(IdempotencyConflictError);
    // "10.0" normalizes to "10.00": same payload.
    expect((await submit({ ...bet, money: Money.from({ amount: "10.0", currency: "BRL" }) })).result.idempotentReplay).toBe(true);
  });

  test("same provider transaction under another key is a conflict", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "10.00");
    await submit(bet);
    await expect(submit({ ...bet, idempotencyKey: `other:${bet.externalTransactionId}` })).rejects.toBeInstanceOf(
      ExternalTransactionConflictError,
    );
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ debits: 1 });
  });
});

describe("out-of-order references (PENDING_REFERENCE)", () => {
  test("a REFUND that arrives before its BET is parked, then applied by the worker", async () => {
    const w = await openWallet(h.app, "100.00");
    const bet = wager(w, "BET", "20.00");
    const refund = wager(w, "REFUND", "20.00", { referenceExternalTransactionId: bet.externalTransactionId });

    const parked = await submit(refund);
    expect(parked.result).toMatchObject({ status: "PENDING_REFERENCE", balance: { amount: "100.00" } });
    expect(await outboxEvents([parked.result.transactionId!])).toEqual(["WagerTransactionPendingReference"]);

    await submit(bet);
    // The BET woke the dependent up: due right now.
    const claims = await h.app.pendingReferenceQueue.claimDue(50, 5_000);
    expect(claims.map((c) => c.transactionId)).toContain(parked.result.transactionId!);
    expect(await h.app.resolvePendingReference.execute(parked.result.transactionId!, "c")).toBe("resolved");

    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", entries: 3 });
    const replay = await submit(refund);
    expect(replay.result).toMatchObject({ status: "PROCESSED", idempotentReplay: true });
  });

  test("a reference that never arrives ends REJECTED with REFERENCE_NOT_FOUND and an event", async () => {
    const w = await openWallet(h.app, "100.00");
    const rollback = wager(w, "ROLLBACK", "5.00", { referenceExternalTransactionId: "never-sent" });
    const parked = await submit(rollback);
    const id = parked.result.transactionId!;

    // Policy in the harness: 3 attempts.
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await h.app.resolvePendingReference.execute(id, "c"));
    expect(results).toEqual(["rescheduled", "rescheduled", "rejected"]);

    const [row] = await h.ds.query(`SELECT status, failure_code FROM wager_transactions WHERE id = $1`, [id]);
    expect(row).toEqual({ status: "REJECTED", failure_code: "REFERENCE_NOT_FOUND" });
    expect(await outboxEvents([id])).toEqual(["WagerTransactionPendingReference", "WagerTransactionRejected"]);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", entries: 1 });
  });
});

describe("intake status (PENDING) and interrupted requests", () => {
  /** What a request that died right after intake leaves behind: the PENDING row and nothing else. */
  async function interruptedAfterIntake(cmd: WagerCommand) {
    const ctx = httpCtx();
    expect(await h.app.intake.register(cmd, computeWagerPayloadHash(cmd), ctx)).toBe("registered");
    const [pending] = await h.app.queries.transactionsByRequestId(ctx.requestId);
    return { ctx, pending: pending! };
  }

  async function outboxRequestIds(transactionId: string): Promise<string[]> {
    const rows: { request_id: string }[] = await h.ds.query(
      `SELECT payload->>'requestId' AS request_id FROM outbox_messages WHERE payload->'data'->>'transactionId' = $1 ORDER BY seq`,
      [transactionId],
    );
    return rows.map((r) => r.request_id);
  }

  test("an interrupted request is visible as PENDING (by requestId) and does not touch the balance", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "30.00");
    const { ctx, pending } = await interruptedAfterIntake(cmd);
    expect(pending).toMatchObject({ status: "PENDING", requestId: ctx.requestId, kind: "BET" });
    expect(pending.processedAt).toBeUndefined();
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", debits: 0 });
    expect(await outboxRequestIds(pending.id)).toEqual([]);
    await submit(cmd); // leave nothing PENDING behind for other suites
  });

  test("a retry with the same key applies the PENDING transaction once; later retries are replays", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "30.00");
    const { pending } = await interruptedAfterIntake(cmd);

    const retry = await submit(cmd);
    expect(retry.result).toMatchObject({ transactionId: pending.id, status: "PROCESSED", idempotentReplay: false });
    expect((await submit(cmd)).result).toMatchObject({ transactionId: pending.id, idempotentReplay: true });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
  });

  test("same key with another payload while PENDING is still a conflict", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "30.00");
    await interruptedAfterIntake(cmd);
    await expect(submit({ ...cmd, money: brl("31.00") })).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", debits: 0 });
    await submit(cmd);
  });

  test("the stalled-transaction worker finishes it under the original requestId", async () => {
    const w = await openWallet(h.app, "100.00");
    const { ctx, pending } = await interruptedAfterIntake(wager(w, "BET", "30.00"));

    const claims = await h.app.stalledTransactionQueue.claimStalled(500, 0);
    const mine = claims.find((c) => c.transactionId === pending.id);
    expect(mine).toEqual({ transactionId: pending.id, walletId: w.id, requestId: ctx.requestId });
    const before = await metricValue(h.metrics, "wagering_stalled_transactions_recovered_total");

    expect(await h.app.recoverStalledTransaction.execute(pending.id, mine!.requestId)).toBe("recovered");
    expect(await h.app.recoverStalledTransaction.execute(pending.id, mine!.requestId)).toBe("skipped");

    const done = await h.app.queries.transaction(pending.id);
    expect(done).toMatchObject({ status: "PROCESSED", requestId: ctx.requestId });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
    expect(await outboxRequestIds(pending.id)).toEqual([ctx.requestId, ctx.requestId]);
    expect(await metricValue(h.metrics, "wagering_stalled_transactions_recovered_total")).toBe(before + 1);
  });

  test("a recent PENDING transaction (request still in flight) is not claimed", async () => {
    const w = await openWallet(h.app, "100.00");
    const { pending } = await interruptedAfterIntake(wager(w, "BET", "1.00"));
    const claims = await h.app.stalledTransactionQueue.claimStalled(500, 60_000);
    expect(claims.map((c) => c.transactionId)).not.toContain(pending.id);
    await submit(wager(w, "BET", "1.00", { externalTransactionId: pending.externalTransactionId }));
  });

  test("provider retry and worker recovery racing on the same PENDING transaction: applied once", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "30.00");
    const { ctx, pending } = await interruptedAfterIntake(cmd);
    await Promise.all([
      submit(cmd),
      h.app.recoverStalledTransaction.execute(pending.id, ctx.requestId),
      submit(cmd),
      h.app.recoverStalledTransaction.execute(pending.id, ctx.requestId),
    ]);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
    expect((await h.app.queries.transaction(pending.id)).status).toBe(WagerTransactionStatus.Processed);
  });

  test("intake never waits for the wallet's writers (their FOR NO KEY UPDATE vs the FK's KEY SHARE)", async () => {
    const w = await openWallet(h.app, "100.00");
    const writer = h.ds.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      // A writer in the middle of settling this wallet holds its row lock...
      await writer.query(`SELECT 1 FROM wallets WHERE id = $1 FOR NO KEY UPDATE`, [w.id]);
      const cmd = wager(w, "BET", "1.00");
      const started = performance.now();
      // ...and the next request is still registered at once (it would wait for lock_timeout otherwise).
      expect(await h.app.intake.register(cmd, computeWagerPayloadHash(cmd), httpCtx())).toBe("registered");
      expect(performance.now() - started).toBeLessThan(1_000);
      await writer.rollbackTransaction();
      await submit(cmd);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  test("SOL-02: FAILED is recorded only for the operation the stored row belongs to", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "30.00");
    const { ctx, pending } = await interruptedAfterIntake(cmd);
    // Same key, other payload: not this row's operation, so it must not decide it.
    const other = { ...cmd, money: brl("31.00") };
    expect(await h.app.recordWagerFailure.execute(other, FailureCode.ProcessingRetriesExhausted, ctx)).toBe(false);
    expect((await h.app.queries.transaction(pending.id)).status).toBe(WagerTransactionStatus.Pending);
    await submit(cmd);
  });

  test("exhausted retries mark the PENDING transaction FAILED (not a second row)", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "30.00");
    const { ctx, pending } = await interruptedAfterIntake(cmd);
    expect(await h.app.recordWagerFailure.execute(cmd, FailureCode.ProcessingRetriesExhausted, ctx)).toBe(true);
    const failed = await h.app.queries.transaction(pending.id);
    expect(failed).toMatchObject({ status: "FAILED", failureCode: FailureCode.ProcessingRetriesExhausted });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", debits: 0 });
  });
});

describe("unknown wallet: one durable decision per key (IDEM-01)", () => {
  const ghost = () => ({ id: Bun.randomUUIDv7(), playerId: Bun.randomUUIDv7() });
  const rejections = async (cmd: WagerCommand) =>
    (await outboxEvents([`${cmd.providerId}:${cmd.externalTransactionId}`])).filter((e) => e === "WagerTransactionRejected").length;
  const sqsCtx = (messageId: string) => ({
    ...httpCtx(),
    source: "sqs" as const,
    inbox: { consumerName: "idem-01", messageId, payloadHash: messageId.padEnd(64, "0").slice(0, 64) },
  });

  test("HTTP: the same key replays the first rejection; one event", async () => {
    const cmd = wager(ghost(), "BET", "10.00");
    const first = await submit(cmd);
    expect(first.result).toEqual({
      transactionId: null,
      status: WagerTransactionStatus.Rejected,
      balance: null,
      failureCode: FailureCode.WalletNotFound,
      idempotentReplay: false,
    });
    expect((await submit(cmd)).result).toEqual({ ...first.result, idempotentReplay: true });
    expect(await rejections(cmd)).toBe(1);
  });

  test("SQS: a new messageId for the same operation is a replay, not a second rejection", async () => {
    const cmd = wager(ghost(), "BET", "10.00");
    expect((await h.app.submitWager.execute(cmd, sqsCtx(`m1-${Bun.randomUUIDv7()}`))).result.idempotentReplay).toBe(false);
    const again = await h.app.submitWager.execute(cmd, sqsCtx(`m2-${Bun.randomUUIDv7()}`));
    expect(again).toMatchObject({ duplicateMessage: false, result: { failureCode: "WALLET_NOT_FOUND", idempotentReplay: true } });
    expect(await rejections(cmd)).toBe(1);
  });

  test("same key with another payload, or the same provider id with another key, is a conflict", async () => {
    const target = ghost();
    const cmd = wager(target, "BET", "10.00");
    await submit(cmd);
    await expect(submit({ ...cmd, money: brl("11.00") })).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(submit({ ...cmd, idempotencyKey: `other-${cmd.idempotencyKey}` })).rejects.toBeInstanceOf(ExternalTransactionConflictError);
    expect(await rejections(cmd)).toBe(1);
  });

  test("IDEM-02: a rejection committed between the key lookup and the provider-id lookup is replayed, not a conflict", async () => {
    const cmd = wager(ghost(), "BET", "10.00");
    let winner: Awaited<ReturnType<typeof submit>> | undefined;
    const racer = submitterOver(
      interleavingUnitOfWork(h.app.uow, "rejections.findByIdempotencyKey", async () => {
        winner = await submit(cmd);
      }),
    );
    const late = await racer.execute(cmd, sqsCtx(`late-${Bun.randomUUIDv7()}`));
    expect(winner?.result.idempotentReplay).toBe(false);
    expect(late.result).toEqual({ ...winner!.result, idempotentReplay: true });
    expect(await rejections(cmd)).toBe(1);
  });

  test("concurrent identical requests across channels: one decision, one event", async () => {
    const cmd = wager(ghost(), "BET", "10.00");
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => submit(cmd)),
      ...Array.from({ length: 4 }, (_, i) => h.app.submitWager.execute(cmd, sqsCtx(`c${i}-${Bun.randomUUIDv7()}`))),
    ]);
    expect(results.filter((r) => !r.result.idempotentReplay)).toHaveLength(1);
    expect(new Set(results.map((r) => r.result.failureCode))).toEqual(new Set([FailureCode.WalletNotFound]));
    expect(await rejections(cmd)).toBe(1);
  });
});

describe("same key arriving on both channels (IDEM-02)", () => {
  test("an HTTP intake committed while a queue delivery settles is applied once, not dead-lettered as a conflict", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "10.00");
    const racer = submitterOver(
      interleavingUnitOfWork(h.app.uow, "transactions.findByIdempotencyKey", async () => {
        expect(await h.app.intake.register(cmd, computeWagerPayloadHash(cmd), httpCtx())).toBe("registered");
      }),
    );
    const messageId = `idem-02-${Bun.randomUUIDv7()}`;
    const delivered = await racer.execute(cmd, {
      ...httpCtx(),
      source: "sqs",
      inbox: { consumerName: "idem-02", messageId, payloadHash: messageId.padEnd(64, "0").slice(0, 64) },
    });
    expect(delivered.result).toMatchObject({ status: "PROCESSED", balance: { amount: "90.00" }, idempotentReplay: false });
    const http = await submit(cmd);
    expect(http.result).toEqual({ ...delivered.result, idempotentReplay: true });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "90.00", debits: 1 });
  });
});

describe("balance limit (SOL-05)", () => {
  test("a credit past numeric(20,2) is REJECTED with BALANCE_LIMIT_EXCEEDED, never left PENDING", async () => {
    const w = await openWallet(h.app, "999999999999999999.99");
    const win = wager(w, "WIN", "0.01");
    const first = await submit(win);
    expect(first.result).toMatchObject({
      status: "REJECTED",
      failureCode: "BALANCE_LIMIT_EXCEEDED",
      balance: { amount: "999999999999999999.99" },
      idempotentReplay: false,
    });
    expect((await submit(win)).result).toEqual({ ...first.result, idempotentReplay: true });
    const [row] = await h.ds.query(`SELECT status, failure_code FROM wager_transactions WHERE idempotency_key = $1`, [win.idempotencyKey]);
    expect(row).toEqual({ status: "REJECTED", failure_code: "BALANCE_LIMIT_EXCEEDED" });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "999999999999999999.99", version: 1, entries: 1 });
  });
});

describe("ledger read side", () => {
  test("plain reads get a scope without writes or locks (SOL-08)", async () => {
    await h.app.uow.read(async (scope) => {
      expect(Object.keys(scope.wallets)).toEqual(["findById"]);
      expect(Object.keys(scope.transactions).sort()).toEqual(["findByExternalId", "findById", "findByIdempotencyKey", "findByRequestId"]);
      expect(Object.keys(scope.ledger)).toEqual(["page"]);
      expect(scope).not.toHaveProperty("outbox");
      expect(scope).not.toHaveProperty("inbox");
    });
  });

  test("cursor pagination is stable and covers every entry once", async () => {
    const w = await openWallet(h.app, "100.00");
    for (let i = 0; i < 7; i++) await submit(wager(w, "BET", "1.00"));
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.app.queries.ledger(w.id, cursor, 3);
      seen.push(...page.items.map((e) => e.walletVersion));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(h.app.queries.ledger(w.id, "garbage", 3)).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
  });
});

describe("reconciliation", () => {
  test("consistent wallet", async () => {
    const w = await openWallet(h.app, "100.00");
    await submit(wager(w, "BET", "12.34"));
    expect(await h.app.reconcileWallet.execute(w.id)).toEqual({
      walletId: w.id,
      storedBalance: { amount: "87.66", currency: "BRL" },
      calculatedBalance: { amount: "87.66", currency: "BRL" },
      difference: { amount: "0.00", currency: "BRL" },
      consistent: true,
      checkedEntries: 2,
      issues: [],
    });
  });

  test("a tampered balance is reported, logged and counted, never corrected", async () => {
    const w = await openWallet(h.app, "100.00");
    const tamper = async (sql: string) => {
      const runner = h.ds.createQueryRunner();
      await runner.connect();
      try {
        // Bypasses the integrity triggers for this session only (superuser),
        // which is exactly the kind of out-of-band write reconciliation exists for.
        await runner.query("SET session_replication_role = replica");
        await runner.query(sql, [w.id]);
      } finally {
        await runner.query("RESET session_replication_role");
        await runner.release();
      }
    };
    await tamper(`UPDATE wallets SET balance = 150.00 WHERE id = $1`);

    const before = await metricValue(h.metrics, "wagering_reconciliations_total", { result: "divergent" });
    const report = await h.app.reconcileWallet.execute(w.id);
    expect(report).toMatchObject({
      consistent: false,
      storedBalance: { amount: "150.00" },
      calculatedBalance: { amount: "100.00" },
      difference: { amount: "50.00" },
    });
    expect(report.issues).toEqual(["BALANCE_MISMATCH", "LAST_ENTRY_MISMATCH"]);
    expect(await metricValue(h.metrics, "wagering_reconciliations_total", { result: "divergent" })).toBe(before + 1);
    expect(h.logs.some((l) => l.msg === "wallet reconciliation found a divergence" && l.walletId === w.id)).toBe(true);
    const [still] = await h.ds.query(`SELECT balance::text FROM wallets WHERE id = $1`, [w.id]);
    expect(still.balance).toBe("150.00");

    await tamper(`UPDATE wallets SET balance = 100.00 WHERE id = $1`);
    expect((await h.app.reconcileWallet.execute(w.id)).consistent).toBe(true);
  });
});
