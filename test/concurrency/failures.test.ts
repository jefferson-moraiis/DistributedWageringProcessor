import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DataSource } from "typeorm";
import { SqsEventPublisher } from "../../src/infrastructure/messaging/sqs-event-publisher";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { SystemClock } from "../../src/infrastructure/system";
import { OutboxPublisherWorker } from "../../src/infrastructure/workers/outbox-publisher";
import { Api, newId, WalletRef } from "../support/api";
import { assertGlobalLedgerInvariant, walletSnapshot } from "../support/db";
import { Harness, openWallet, startHarness } from "../support/harness";
import { Instance, startInstance, stopAll, waitFor } from "../support/instances";
import {
  approximateCounts,
  createIsolatedQueues,
  deleteQueues,
  drain,
  IsolatedQueues,
  sendWagerMessage,
  testSqsClient,
} from "../support/sqs";

/**
 * Crashes and restarts with real processes: SIGKILL between commit and ack,
 * a publisher dying with a lease, references arriving late, and a cluster
 * restart mid-load. Each scenario ends with the global ledger invariant.
 */
let h: Harness;
let ds: DataSource;
const sqs = testSqsClient();
let running: Instance[] = [];
const queueSets: IsolatedQueues[] = [];

beforeAll(async () => {
  h = await startHarness();
  ds = h.ds;
});

afterEach(async () => {
  await stopAll(running, "SIGKILL");
  running = [];
});

afterAll(async () => {
  for (const q of queueSets) await deleteQueues(sqs, q);
  sqs.destroy();
  await assertGlobalLedgerInvariant(ds);
  await h.close();
});

async function queuesFor(label: string, visibility = 3): Promise<IsolatedQueues> {
  const q = await createIsolatedQueues(sqs, label, 5, visibility);
  queueSets.push(q);
  return q;
}

async function instance(name: string, env: Record<string, string>): Promise<Instance> {
  const i = await startInstance(name, env);
  running.push(i);
  return i;
}

function wagerData(w: WalletRef, kind: string, amount: string, extra: Record<string, unknown> = {}) {
  const externalTransactionId = (extra.externalTransactionId as string | undefined) ?? `ext-${newId()}`;
  return {
    providerId: "provider-a",
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    playerId: w.playerId,
    walletId: w.id,
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind,
    money: { amount, currency: "BRL" },
    ...extra,
  };
}

async function publishBacklog(q: IsolatedQueues): Promise<void> {
  const worker = new OutboxPublisherWorker(
    h.app.outboxStore,
    new SqsEventPublisher(sqs, q.urls.events),
    new SystemClock(),
    h.metrics,
    new JsonLogger({}, "error", () => undefined),
    { instanceId: "test-drain", batchSize: 500, leaseMs: 5_000, pollIntervalMs: 50, backoff: { baseDelayMs: 100, maxDelayMs: 500 } },
  );
  while ((await worker.publishBatch()).busy) {
    // drain
  }
  await drain(sqs, q.urls.events, 1);
}

const drained = (url: string) => async () => {
  const c = await approximateCounts(sqs, url);
  return c.visible === 0 && c.inFlight === 0;
};

describe("failure recovery", () => {
  test("instance killed right after intake: the transaction stays PENDING, is visible, and is finished once", async () => {
    const q = await queuesFor("crash-intake");
    const w = await openWallet(h.app, "100.00");
    const crashing = await instance("crash-after-intake", {
      ...q.env,
      FAULT_INJECTION: "crash-after-intake",
      ENABLE_SQS_CONSUMER: "false",
      ENABLE_OUTBOX_PUBLISHER: "false",
      ENABLE_PENDING_REFERENCE_WORKER: "false",
      ENABLE_STALLED_TRANSACTION_WORKER: "false",
    });
    const requestId = `req-${newId()}`;
    const externalTransactionId = `ext-${newId()}`;
    const body = {
      providerId: "provider-a",
      roundId: "round-1",
      gameId: "fortune-chimp",
      externalTransactionId,
      playerId: w.playerId,
      walletId: w.id,
      kind: "BET",
      money: { amount: "30.00", currency: "BRL" },
    };
    const headers = { "Idempotency-Key": `provider-a:${externalTransactionId}`, "X-Request-Id": requestId };
    // The process dies mid-request: the client sees the connection drop, not an answer.
    const lost = await new Api([crashing.url]).request("POST", "/wagering/transactions", body, headers).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(Error);
    expect(await crashing.exited).not.toBe(0);

    const rowFor = async () =>
      (await ds.query(`SELECT id, status, request_id FROM wager_transactions WHERE idempotency_key = $1`, [headers["Idempotency-Key"]]))[0] as
        | { id: string; status: string; request_id: string }
        | undefined;
    expect(await rowFor()).toMatchObject({ status: "PENDING", request_id: requestId });
    expect(await walletSnapshot(ds, w.id)).toMatchObject({ balance: "100.00", debits: 0 });

    const healthy = await instance("stalled-recovery", {
      ...q.env,
      ENABLE_SQS_CONSUMER: "false",
      STALLED_TRANSACTION_AFTER_MS: "500",
      STALLED_TRANSACTION_POLL_INTERVAL_MS: "200",
    });
    await waitFor(async () => (await rowFor())?.status === "PROCESSED", 20_000, "stalled transaction recovered");
    expect(await walletSnapshot(ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
    expect(await healthy.metric("wagering_stalled_transactions_recovered_total")).toBeGreaterThanOrEqual(1);

    // The provider's retry after the timeout is a plain replay.
    const retry = await new Api([healthy.url]).request("POST", "/wagering/transactions", body, headers);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ status: "PROCESSED", idempotentReplay: true, transactionId: (await rowFor())!.id });
    expect(await walletSnapshot(ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });

    // The recovery is logged under the original request.
    await Bun.sleep(200);
    const logs = readFileSync(healthy.logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logs.some((r) => r.msg === "stalled transaction recovered" && r.requestId === requestId)).toBe(true);
    await assertGlobalLedgerInvariant(ds);
  });

  test("worker killed after commit and before ack: redelivery is deduplicated, one debit", async () => {
    const q = await queuesFor("crash-ack");
    const w = await openWallet(h.app, "100.00");
    const crashing = await instance("crash-before-ack", {
      ...q.env,
      FAULT_INJECTION: "crash-after-commit-before-ack",
      ENABLE_OUTBOX_PUBLISHER: "false",
      ENABLE_PENDING_REFERENCE_WORKER: "false",
    });
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${newId()}`, walletId: w.id, data: wagerData(w, "BET", "30.00") });

    const exitCode = await crashing.exited;
    expect(exitCode).not.toBe(0);
    // Committed, but never acked: the message is still in flight.
    expect(await walletSnapshot(ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
    const left = await approximateCounts(sqs, q.urls.wager);
    expect(left.inFlight + left.visible).toBe(1);

    const healthy = await instance("after-crash", q.env);
    await waitFor(drained(q.urls.wager), 30_000, "redelivered message acked");
    expect(await walletSnapshot(ds, w.id)).toMatchObject({ balance: "70.00", debits: 1 });
    expect(await healthy.metric("wagering_duplicates_total", { layer: "inbox" })).toBe(1);
    await assertGlobalLedgerInvariant(ds);
  });

  test("publisher killed after claiming the outbox: another instance publishes once the lease expires", async () => {
    const q = await queuesFor("crash-outbox");
    // The crashing publisher must start with an empty backlog, or it would die during startup.
    await publishBacklog(q);
    const crashing = await instance("crash-after-claim", {
      ...q.env,
      FAULT_INJECTION: "crash-after-outbox-claim",
      ENABLE_SQS_CONSUMER: "false",
      ENABLE_PENDING_REFERENCE_WORKER: "false",
    });
    // Events committed by "someone else" (the in-process app): the crashing publisher claims and dies.
    const wallets = await Promise.all(Array.from({ length: 5 }, () => openWallet(h.app, "10.00")));
    expect(await crashing.exited).not.toBe(0);

    const ids = wallets.map((w) => w.id);
    // Committed and claimed by the dead publisher, not published.
    const stranded: { id: string }[] = await ds.query(
      `SELECT id FROM outbox_messages WHERE locked_by = 'crash-after-claim' AND published_at IS NULL`,
    );
    expect(stranded.length).toBeGreaterThan(0);

    await instance("publisher-2", { ...q.env, ENABLE_SQS_CONSUMER: "false" });
    await waitFor(
      async () =>
        (await ds.query(`SELECT 1 FROM outbox_messages WHERE aggregate_id = ANY($1) AND published_at IS NULL`, [ids])).length === 0,
      20_000,
      "events published after lease expiry",
    );
    const [lease] = await ds.query(
      `SELECT bool_and(published_at IS NOT NULL) AS published FROM outbox_messages WHERE id = ANY($1)`,
      [stranded.map((r) => r.id)],
    );
    expect(lease.published).toBe(true);
    const events = await drain(sqs, q.urls.events);
    const aggregates = new Set(events.map((m) => JSON.parse(m.Body ?? "{}").aggregateId));
    for (const id of ids) expect(aggregates.has(id)).toBe(true);
  });

  test("REFUND and ROLLBACK delivered before their references are applied once the references arrive", async () => {
    const q = await queuesFor("out-of-order");
    const instances = await Promise.all(["ooo-1", "ooo-2", "ooo-3"].map((n) => instance(n, q.env)));
    const api = new Api(instances.map((i) => i.url));
    const w = await api.createWallet("100.00");

    // HTTP: ROLLBACK of a WIN that has not happened yet.
    const winId = `win-${newId()}`;
    const rollback = await api.submit({
      externalTransactionId: `rb-${newId()}`,
      playerId: w.playerId,
      walletId: w.id,
      kind: "ROLLBACK",
      money: { amount: "40.00", currency: "BRL" },
      referenceExternalTransactionId: winId,
    });
    expect(rollback.status).toBe(202);

    // Queue: REFUND first, its BET afterwards (same group, so FIFO keeps this wrong order).
    const betId = `bet-${newId()}`;
    const refund = wagerData(w, "REFUND", "25.00", { referenceExternalTransactionId: betId });
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${newId()}`, walletId: w.id, data: refund });
    await sendWagerMessage(sqs, q.urls.wager, {
      messageId: `msg-${newId()}`,
      walletId: w.id,
      data: wagerData(w, "BET", "25.00", { externalTransactionId: betId }),
    });
    await api.submit({
      externalTransactionId: winId,
      playerId: w.playerId,
      walletId: w.id,
      kind: "WIN",
      money: { amount: "40.00", currency: "BRL" },
    });

    await waitFor(
      async () => {
        const [r] = await ds.query(
          `SELECT count(*)::int AS n FROM wager_transactions
            WHERE wallet_id = $1 AND kind IN ('REFUND', 'ROLLBACK') AND status = 'PROCESSED'`,
          [w.id],
        );
        return r.n === 2;
      },
      30_000,
      "both reversals processed",
    );
    // 100 - 25 (BET) + 25 (REFUND) + 40 (WIN) - 40 (ROLLBACK)
    expect(await walletSnapshot(ds, w.id)).toEqual({ balance: "100.00", version: 5, entries: 5, debits: 2, credits: 3 });
    const replay = await api.transactionByExternalId("provider-a", refund.externalTransactionId);
    expect(replay.body).toMatchObject({ status: "PROCESSED" });
    await assertGlobalLedgerInvariant(ds);
  });

  test("cluster restart mid-load (SIGKILL one, SIGTERM the rest): final state is consistent", async () => {
    const q = await queuesFor("restart", 3);
    const first = await Promise.all(["load-1", "load-2", "load-3"].map((n) => instance(n, q.env)));
    const api = new Api(first.map((i) => i.url));
    const wallets = await Promise.all(Array.from({ length: 8 }, () => api.createWallet("200.00")));

    // Mixed traffic over HTTP and SQS while the cluster goes down.
    const sent: { walletId: string; key: string }[] = [];
    const queueTraffic = (async () => {
      for (let round = 0; round < 6; round++) {
        await Promise.all(
          wallets.map((w) => {
            const data = wagerData(w, "BET", "3.00");
            sent.push({ walletId: w.id, key: data.idempotencyKey });
            return sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${newId()}`, walletId: w.id, data });
          }),
        );
        await Bun.sleep(150);
      }
    })();
    const httpTraffic = Promise.allSettled(
      wallets.flatMap((w) =>
        Array.from({ length: 5 }, () =>
          api.submit({
            externalTransactionId: `http-${newId()}`,
            playerId: w.playerId,
            walletId: w.id,
            kind: "BET",
            money: { amount: "2.00", currency: "BRL" },
          }),
        ),
      ),
    );

    await Bun.sleep(300);
    first[0]!.proc.kill("SIGKILL");
    await Promise.all([queueTraffic, httpTraffic]);
    await Promise.all(first.slice(1).map((i) => i.stop("SIGTERM")));
    for (const i of first.slice(1)) {
      // Graceful path: consumer and workers drained, pool closed.
      expect(readFileSync(i.logFile, "utf8")).toContain('"msg":"shutdown complete"');
    }
    running = [];

    // Restart: a fresh cluster finishes whatever was left in the queue.
    const second = await Promise.all(["load-1b", "load-2b", "load-3b"].map((n) => instance(n, q.env)));
    await waitFor(drained(q.urls.wager), 60_000, "queue drained after restart");

    for (const { key } of sent) {
      const [tx] = await ds.query(`SELECT status FROM wager_transactions WHERE idempotency_key = $1`, [key]);
      expect(tx?.status).toBe("PROCESSED");
    }
    const api2 = new Api(second.map((i) => i.url));
    for (const w of wallets) {
      const rec = await api2.reconcile(w.id);
      expect(rec.body).toMatchObject({ consistent: true, issues: [] });
      const [dupes] = await ds.query(
        `SELECT count(*)::int AS n FROM (SELECT transaction_id FROM wallet_ledger_entries WHERE wallet_id = $1
          GROUP BY transaction_id HAVING count(*) > 1) d`,
        [w.id],
      );
      expect(dupes.n).toBe(0);
    }
    await assertGlobalLedgerInvariant(ds);
  });
});
