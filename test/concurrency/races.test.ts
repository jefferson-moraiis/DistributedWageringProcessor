import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DataSource } from "typeorm";
import { Api, newId, WalletRef } from "../support/api";
import { assertGlobalLedgerInvariant, startDataSource, walletSnapshot } from "../support/db";
import { Instance, startInstance, stopAll, waitFor } from "../support/instances";
import { approximateCounts, createIsolatedQueues, deleteQueues, IsolatedQueues, sendWagerMessage, testSqsClient } from "../support/sqs";

/**
 * Real parallelism: three separate OS processes (each with its own pool,
 * consumer and workers) hit the same PostgreSQL and the same queue. Requests
 * are fired together and spread round-robin across the instances.
 */
let ds: DataSource;
let instances: Instance[];
let api: Api;
let queues: IsolatedQueues;
const sqs = testSqsClient();

beforeAll(async () => {
  ds = await startDataSource();
  queues = await createIsolatedQueues(sqs, "races", 5, 10);
  instances = await Promise.all(["race-1", "race-2", "race-3"].map((name) => startInstance(name, queues.env)));
  api = new Api(instances.map((i) => i.url));
});

afterAll(async () => {
  await stopAll(instances ?? []);
  await deleteQueues(sqs, queues);
  sqs.destroy();
  await assertGlobalLedgerInvariant(ds);
  await ds.destroy();
});

const bet = (w: WalletRef, amount: string, externalTransactionId = `ext-${newId()}`) => ({
  externalTransactionId,
  playerId: w.playerId,
  walletId: w.id,
  kind: "BET",
  money: { amount, currency: "BRL" },
});

describe("concurrency", () => {
  test("the same BET sent 50 times in parallel to 3 instances debits once", async () => {
    const w = await api.createWallet("100.00");
    const body = bet(w, "10.00");
    const responses = await Promise.all(Array.from({ length: 50 }, () => api.submit(body)));

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(49);
    const ids = new Set(responses.map((r) => r.body.transactionId));
    expect(ids.size).toBe(1);
    for (const r of responses) expect(r.body.balance).toEqual({ amount: "90.00", currency: "BRL" });

    expect(await walletSnapshot(ds, w.id)).toEqual({ balance: "90.00", version: 2, entries: 2, debits: 1, credits: 1 });
    await assertGlobalLedgerInvariant(ds);
  });

  test("100.00 − 80.00 − 80.00 at the same time: one PROCESSED, one REJECTED, balance 20.00 (x10 wallets)", async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => api.createWallet("100.00")));
    await Promise.all(
      wallets.map(async (w) => {
        const [a, b] = await Promise.all([
          api.submit(bet(w, "80.00"), undefined, instances[0]!.url),
          api.submit(bet(w, "80.00"), undefined, instances[1]!.url),
        ]);
        const outcomes = [a.body, b.body].map((x) => `${x.status}:${x.failureCode ?? ""}`).sort();
        expect(outcomes).toEqual(["PROCESSED:", "REJECTED:INSUFFICIENT_FUNDS"]);
        expect([a.status, b.status].sort()).toEqual([201, 422]);
        expect(await walletSnapshot(ds, w.id)).toEqual({ balance: "20.00", version: 2, entries: 2, debits: 1, credits: 1 });
      }),
    );
    await assertGlobalLedgerInvariant(ds);
  });

  test("hot wallet: 80 concurrent 1.00 bets against 50.00 — exactly 50 succeed, balance never negative", async () => {
    const w = await api.createWallet("50.00");
    const responses = await Promise.all(Array.from({ length: 80 }, () => api.submit(bet(w, "1.00"))));
    const processed = responses.filter((r) => r.body.status === "PROCESSED");
    const rejected = responses.filter((r) => r.body.failureCode === "INSUFFICIENT_FUNDS");
    expect(processed).toHaveLength(50);
    expect(rejected).toHaveLength(30);
    // Every balance observed by a processed bet is distinct: no two writers saw the same version.
    expect(new Set(processed.map((r) => r.body.balance?.amount)).size).toBe(50);
    expect(await walletSnapshot(ds, w.id)).toEqual({ balance: "0.00", version: 51, entries: 51, debits: 50, credits: 1 });
    expect(await Promise.all(instances.map((i) => i.metric("wagering_lock_conflicts_total", { reason: "contended" })))).toSatisfy(
      (values: number[]) => values.reduce((a, b) => a + b, 0) > 0,
    );
    await assertGlobalLedgerInvariant(ds);
  });

  test("distinct wallets are processed in parallel without interfering", async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, () => api.createWallet("100.00")));
    const started = performance.now();
    await Promise.all(wallets.flatMap((w) => Array.from({ length: 5 }, () => api.submit(bet(w, "7.00")))));
    const elapsed = performance.now() - started;
    for (const w of wallets) {
      expect(await walletSnapshot(ds, w.id)).toEqual({ balance: "65.00", version: 6, entries: 6, debits: 5, credits: 1 });
    }
    expect(elapsed).toBeLessThan(30_000);
    await assertGlobalLedgerInvariant(ds);
  });

  test("three consumers on one FIFO queue: every message applied once, wallets in parallel", async () => {
    const wallets = await Promise.all(Array.from({ length: 12 }, () => api.createWallet("100.00")));
    const sends: Promise<void>[] = [];
    for (const w of wallets) {
      for (let i = 0; i < 4; i++) {
        const externalTransactionId = `sqs-${newId()}`;
        const data = {
          providerId: "provider-a",
          externalTransactionId,
          idempotencyKey: `provider-a:${externalTransactionId}`,
          playerId: w.playerId,
          walletId: w.id,
          roundId: "round-1",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "5.00", currency: "BRL" },
        };
        const messageId = `msg-${newId()}`;
        sends.push(sendWagerMessage(sqs, queues.urls.wager, { messageId, walletId: w.id, data }));
        // A duplicate delivery of every message (different broker dedup id).
        sends.push(sendWagerMessage(sqs, queues.urls.wager, { messageId, walletId: w.id, data, deduplicationId: `${messageId}-dup` }));
      }
    }
    await Promise.all(sends);

    await waitFor(
      async () => {
        const c = await approximateCounts(sqs, queues.urls.wager);
        return c.visible === 0 && c.inFlight === 0;
      },
      60_000,
      "queue drained",
    );
    for (const w of wallets) {
      expect(await walletSnapshot(ds, w.id)).toMatchObject({ balance: "80.00", debits: 4 });
    }
    const consumedBy = await Promise.all(instances.map((i) => i.metric("wagering_sqs_messages_total", { outcome: "acked" })));
    expect(consumedBy.filter((n) => n > 0).length).toBeGreaterThanOrEqual(2);
    await assertGlobalLedgerInvariant(ds);
  });
});
