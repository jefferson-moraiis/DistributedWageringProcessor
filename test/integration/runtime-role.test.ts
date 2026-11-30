import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { computeWagerPayloadHash } from "../../src/application/wagering/wager-command";
import { grantRuntimeRole } from "../../src/infrastructure/persistence/runtime-role";
import { Api, newId } from "../support/api";
import { assertGlobalLedgerInvariant } from "../support/db";
import { TEST_ENV } from "../support/env";
import { Harness, httpCtx, startHarness, wager } from "../support/harness";
import { Instance, startInstance, waitFor } from "../support/instances";
import { createIsolatedQueues, deleteQueues, IsolatedQueues, sendWagerMessage, testSqsClient } from "../support/sqs";

/**
 * DB-01: the service runs as a least-privilege role, granted by the same code
 * the compose `migrate` service uses. First the refusals, straight in SQL;
 * then the whole service — HTTP, SQS consumer, outbox relay and both workers —
 * started with only that role's credentials.
 */
const ROLE = "wagering_runtime_test";
const PASSWORD = `pw-${newId()}`;
const roleUrl = (() => {
  const url = new URL(TEST_ENV.databaseUrl);
  url.username = ROLE;
  url.password = PASSWORD;
  return url.toString();
})();

let h: Harness;
let pg: Client;
let instance: Instance;
let queues: IsolatedQueues;
const sqs = testSqsClient();

beforeAll(async () => {
  h = await startHarness();
  await grantRuntimeRole(h.ds, ROLE, PASSWORD);
  pg = new Client({ connectionString: roleUrl });
  await pg.connect();
  queues = await createIsolatedQueues(sqs, "runtime-role");
  instance = await startInstance("runtime-role", {
    ...queues.env,
    DATABASE_URL: roleUrl,
    STALLED_TRANSACTION_AFTER_MS: "500",
    STALLED_TRANSACTION_POLL_INTERVAL_MS: "200",
  });
});

afterAll(async () => {
  await instance?.stop();
  await pg?.end();
  await deleteQueues(sqs, queues);
  sqs.destroy();
  await assertGlobalLedgerInvariant(h.ds);
  await h.close();
});

async function refused(sql: string): Promise<string | undefined> {
  try {
    await pg.query(sql);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("runtime role privileges", () => {
  test("is not a superuser, owns nothing and cannot switch triggers off", async () => {
    const { rows } = await pg.query(`
      SELECT r.rolsuper, has_parameter_privilege('session_replication_role', 'SET') AS can_skip_triggers,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relowner = r.oid) AS owned
        FROM pg_roles r WHERE r.rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, can_skip_triggers: false, owned: 0 });
    expect(await refused(`SET session_replication_role = replica`)).toBe("42501");
  });

  test("no DELETE, TRUNCATE, DDL, nor UPDATE of append-only tables", async () => {
    expect(await refused(`DELETE FROM wallets`)).toBe("42501");
    expect(await refused(`TRUNCATE wallet_ledger_entries`)).toBe("42501");
    expect(await refused(`UPDATE wallet_ledger_entries SET amount = amount`)).toBe("42501");
    expect(await refused(`UPDATE inbox_messages SET processed_at = now()`)).toBe("42501");
    expect(await refused(`UPDATE unknown_wallet_rejections SET kind = kind`)).toBe("42501");
    expect(await refused(`CREATE TABLE intruder (id int)`)).toBe("42501");
    expect(await refused(`ALTER TABLE wallets DISABLE TRIGGER ALL`)).toBe("42501");
  });
});

describe("the whole service under the runtime role", () => {
  test("HTTP, SQS, outbox relay, pending-reference and stalled-transaction workers all work", async () => {
    const api = new Api([instance.url]);
    expect((await api.request("GET", "/health/ready")).status).toBe(200);
    const w = await api.createWallet("100.00");

    // HTTP: new, replay, out-of-order reversal resolved by the worker.
    const betId = `bet-${newId()}`;
    const refund = await api.submit({
      externalTransactionId: `refund-${newId()}`,
      playerId: w.playerId,
      walletId: w.id,
      kind: "REFUND",
      money: { amount: "10.00", currency: "BRL" },
      referenceExternalTransactionId: betId,
    });
    expect(refund.status).toBe(202);
    const bet = { externalTransactionId: betId, playerId: w.playerId, walletId: w.id, kind: "BET", money: { amount: "10.00", currency: "BRL" } };
    expect((await api.submit(bet)).status).toBe(201);
    expect((await api.submit(bet)).status).toBe(200);

    // Unknown wallet: durable rejection, replayed.
    const ghost = { externalTransactionId: `g-${newId()}`, playerId: newId(), walletId: newId(), kind: "BET", money: { amount: "1.00", currency: "BRL" } };
    expect((await api.submit(ghost)).status).toBe(422);
    expect((await api.submit(ghost)).body).toMatchObject({ idempotentReplay: true });

    // SQS consumer.
    const externalTransactionId = `sqs-${newId()}`;
    await sendWagerMessage(sqs, queues.urls.wager, {
      messageId: `msg-${newId()}`,
      walletId: w.id,
      data: {
        providerId: "provider-a",
        externalTransactionId,
        idempotencyKey: `provider-a:${externalTransactionId}`,
        playerId: w.playerId,
        walletId: w.id,
        roundId: "round-1",
        gameId: "fortune-chimp",
        kind: "BET",
        money: { amount: "5.00", currency: "BRL" },
      },
    });

    // Stalled-transaction worker: a PENDING left by an "interrupted" request.
    const stalled = wager(w, "BET", "1.00");
    await h.app.intake.register(stalled, computeWagerPayloadHash(stalled), httpCtx());

    // 100 - 10 (BET) + 10 (REFUND) - 5 (SQS) - 1 (stalled)
    await waitFor(async () => (await api.wallet(w.id)).body.balance.amount === "94.00", 20_000, "all flows applied");
    expect((await api.transactionByExternalId("provider-a", stalled.externalTransactionId)).body).toMatchObject({ status: "PROCESSED" });

    // Outbox relay: everything this wallet caused is published.
    await waitFor(
      async () =>
        (
          await h.ds.query(
            `SELECT 1 FROM outbox_messages WHERE published_at IS NULL
               AND (aggregate_id = $1 OR payload->'data'->>'walletId' = $1)`,
            [w.id],
          )
        ).length === 0,
      20_000,
      "events published",
    );
    expect((await api.reconcile(w.id)).body).toMatchObject({ consistent: true });
  });
});
