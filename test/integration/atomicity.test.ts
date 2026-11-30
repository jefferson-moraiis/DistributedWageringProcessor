import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WagerDecisionRecorder } from "../../src/application/wagering/decision-recorder";
import { SubmitWagerTransactionUseCase } from "../../src/application/wagering/submit-wager-transaction";
import { ReferenceRetryPolicy } from "../../src/domain/wagering/reference-retry-policy";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { assertGlobalLedgerInvariant, walletSnapshot } from "../support/db";
import { failingUnitOfWork, Harness, openWallet, startHarness, uuid, wager } from "../support/harness";

/**
 * Transaction row, wallet balance, ledger entry, inbox record and outbox
 * event commit together or not at all. A failure injected at the last write
 * of the settlement must leave no trace of the others — only the PENDING row
 * committed at intake, which is exactly what makes the interruption visible.
 */
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await assertGlobalLedgerInvariant(h.ds);
  await h.close();
});

function submitWith(failOn: "outbox.enqueue" | "ledger.append") {
  return new SubmitWagerTransactionUseCase({
    uow: failingUnitOfWork(h.app.uow, failOn),
    clock: h.app.clock,
    ids: h.app.ids,
    intake: h.app.intake,
    retryPolicy: new ReferenceRetryPolicy(ReferenceRetryPolicy.defaults),
    recorder: new WagerDecisionRecorder(h.app.ids),
    metrics: h.metrics,
    logger: new JsonLogger({}, "error", () => undefined),
  });
}

async function traces(walletId: string, idempotencyKey: string, messageId: string) {
  const [row] = await h.ds.query(
    `SELECT (SELECT count(*)::int FROM wager_transactions WHERE idempotency_key = $2) AS transactions,
            (SELECT count(*)::int FROM inbox_messages WHERE message_id = $3) AS inbox,
            (SELECT count(*)::int FROM outbox_messages WHERE aggregate_id = $1) AS outbox`,
    [walletId, idempotencyKey, messageId],
  );
  return row as { transactions: number; inbox: number; outbox: number };
}

async function intakeRow(idempotencyKey: string) {
  const [row] = await h.ds.query(`SELECT status, request_id, processed_at FROM wager_transactions WHERE idempotency_key = $1`, [
    idempotencyKey,
  ]);
  return row as { status: string; request_id: string | null; processed_at: Date | null } | undefined;
}

describe("atomicity between wallet, ledger, inbox and outbox", () => {
  for (const failOn of ["outbox.enqueue", "ledger.append"] as const) {
    test(`failure in ${failOn} rolls everything back`, async () => {
      const w = await openWallet(h.app, "100.00");
      const outboxBefore = (await traces(w.id, "-", "-")).outbox;
      const cmd = wager(w, "BET", "30.00");
      const messageId = `msg-${uuid()}`;
      const ctx = {
        source: "sqs" as const,
        requestId: messageId,
        correlationId: uuid(),
        inbox: { consumerName: "atomicity-test", messageId, payloadHash: "f".repeat(64) },
      };

      await expect(submitWith(failOn).execute(cmd, ctx)).rejects.toThrow("injected failure");

      expect(await walletSnapshot(h.ds, w.id)).toEqual({ balance: "100.00", version: 1, entries: 1, debits: 0, credits: 1 });
      // Only the intake survives: the transaction is visible as PENDING, with the request that brought it.
      expect(await traces(w.id, cmd.idempotencyKey, messageId)).toEqual({ transactions: 1, inbox: 0, outbox: outboxBefore });
      expect(await intakeRow(cmd.idempotencyKey)).toEqual({ status: "PENDING", request_id: messageId, processed_at: null });

      // The same message processed for real afterwards is applied exactly once:
      // the failed attempt did not leave an inbox record that would swallow it.
      const ok = await h.app.submitWager.execute(cmd, ctx);
      expect(ok).toMatchObject({ duplicateMessage: false, result: { status: "PROCESSED", balance: { amount: "70.00" } } });
      expect(await traces(w.id, cmd.idempotencyKey, messageId)).toMatchObject({ transactions: 1, inbox: 1 });
      expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
      expect(await intakeRow(cmd.idempotencyKey)).toMatchObject({ status: "PROCESSED", request_id: messageId });
    });
  }

  test("inbox: the second delivery of a committed message changes nothing", async () => {
    const w = await openWallet(h.app, "100.00");
    const cmd = wager(w, "BET", "10.00");
    const ctx = {
      source: "sqs" as const,
      requestId: uuid(),
      correlationId: uuid(),
      inbox: { consumerName: "atomicity-test", messageId: `msg-${uuid()}`, payloadHash: "a".repeat(64) },
    };
    const first = await h.app.submitWager.execute(cmd, ctx);
    const outboxAfterFirst = (await traces(w.id, "-", "-")).outbox;
    const second = await h.app.submitWager.execute(cmd, ctx);
    expect(second.duplicateMessage).toBe(true);
    expect(second.result).toEqual({ ...first.result, idempotentReplay: true });
    expect((await traces(w.id, "-", "-")).outbox).toBe(outboxAfterFirst);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "90.00", debits: 1 });

    // Same messageId, different payload: a broken producer, surfaced as a conflict.
    await expect(
      h.app.submitWager.execute(cmd, { ...ctx, inbox: { ...ctx.inbox, payloadHash: "b".repeat(64) } }),
    ).rejects.toMatchObject({ code: "INBOX_MESSAGE_CONFLICT" });
  });
});
