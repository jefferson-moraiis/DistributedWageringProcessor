import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { computeWagerPayloadHash } from "../../src/application/wagering/wager-command";
import { TEST_ENV } from "../support/env";
import { Harness, httpCtx, openWallet, startHarness, uuid, wager, WalletHandle } from "../support/harness";

/**
 * Every guarantee of README §6 enforced by the schema itself: these writes
 * bypass the application entirely (raw SQL on a plain connection) and must be
 * refused by PostgreSQL.
 */
let h: Harness;
let pg: Client;
let wallet: WalletHandle;
let betId: string;

async function expectRefused(statements: string | string[], code: string, constraint?: string): Promise<void> {
  const list = Array.isArray(statements) ? statements : [statements];
  await pg.query("BEGIN");
  let error: { code?: string; constraint?: string } | undefined;
  try {
    for (const s of list) await pg.query(s);
    await pg.query("COMMIT"); // deferred constraint triggers fire here
  } catch (e) {
    error = e as { code?: string; constraint?: string };
  } finally {
    await pg.query("ROLLBACK").catch(() => undefined);
  }
  expect(error, `expected SQLSTATE ${code} for: ${list.join("; ")}`).toBeDefined();
  expect(error?.code).toBe(code);
  if (constraint) expect(error?.constraint).toBe(constraint);
}

beforeAll(async () => {
  h = await startHarness();
  pg = new Client({ connectionString: TEST_ENV.databaseUrl });
  await pg.connect();
  wallet = await openWallet(h.app, "100.00");
  const bet = await h.app.submitWager.execute(wager(wallet, "BET", "10.00"), httpCtx());
  betId = bet.result.transactionId!;
});

afterAll(async () => {
  await pg?.end();
  await h?.close();
});

describe("wallets", () => {
  test("balance can never be negative", async () => {
    await expectRefused(`UPDATE wallets SET balance = -1, version = version + 1 WHERE id = '${wallet.id}'`, "23514");
  });

  test("one wallet per (playerId, currency)", async () => {
    await expectRefused(
      `INSERT INTO wallets VALUES ('${uuid()}', '${wallet.playerId}', 'BRL', 0, 1, now(), now())`,
      "23505",
      "wallets_player_currency_uq",
    );
  });

  test("a balance change without its ledger entry fails at COMMIT", async () => {
    await expectRefused(`UPDATE wallets SET balance = balance + 1, version = version + 1 WHERE id = '${wallet.id}'`, "23514");
  });

  test("version moves by exactly +1, and only with the balance", async () => {
    await expectRefused(`UPDATE wallets SET balance = balance + 1, version = version + 2 WHERE id = '${wallet.id}'`, "23514");
    await expectRefused(`UPDATE wallets SET version = version + 1 WHERE id = '${wallet.id}'`, "23514");
  });

  test("wallets cannot be deleted, truncated, or change owner/currency", async () => {
    await expectRefused(`DELETE FROM wallets WHERE id = '${wallet.id}'`, "23001");
    await expectRefused(`TRUNCATE wallets CASCADE`, "23001");
    await expectRefused(`UPDATE wallets SET currency = 'USD' WHERE id = '${wallet.id}'`, "23001");
  });
});

describe("ledger", () => {
  test("is append-only: UPDATE, DELETE and TRUNCATE are refused", async () => {
    await expectRefused(`UPDATE wallet_ledger_entries SET amount = amount + 1 WHERE wallet_id = '${wallet.id}'`, "23001");
    await expectRefused(`DELETE FROM wallet_ledger_entries WHERE wallet_id = '${wallet.id}'`, "23001");
    await expectRefused(`TRUNCATE wallet_ledger_entries`, "23001");
  });

  test("an entry must balance: before ± amount = after", async () => {
    await expectRefused(
      `INSERT INTO wallet_ledger_entries VALUES
         ('${uuid()}', '${wallet.id}', '${betId}', 'DEBIT', 10, 'BRL', 90, 85, 3, now())`,
      "23514",
    );
  });

  test("at most one entry per transaction and wallet", async () => {
    const [w] = await pg.query(`SELECT balance, version FROM wallets WHERE id = $1`, [wallet.id]).then((r) => r.rows);
    await expectRefused(
      [
        `UPDATE wallets SET balance = balance - 10, version = version + 1 WHERE id = '${wallet.id}'`,
        `INSERT INTO wallet_ledger_entries VALUES
           ('${uuid()}', '${wallet.id}', '${betId}', 'DEBIT', 10, 'BRL', ${w.balance}::numeric, ${w.balance}::numeric - 10, ${w.version + 1}, now())`,
      ],
      "23505",
      "le_transaction_wallet_uq",
    );
  });

  test("an entry must belong to a PROCESSED, balance-affecting transaction", async () => {
    const rejected = await h.app.submitWager.execute(wager(wallet, "BET", "5000.00"), httpCtx());
    const [w] = await pg.query(`SELECT balance, version FROM wallets WHERE id = $1`, [wallet.id]).then((r) => r.rows);
    await expectRefused(
      [
        `UPDATE wallets SET balance = balance - 1, version = version + 1 WHERE id = '${wallet.id}'`,
        `INSERT INTO wallet_ledger_entries VALUES
           ('${uuid()}', '${wallet.id}', '${rejected.result.transactionId}', 'DEBIT', 1, 'BRL',
            ${w.balance}::numeric, ${w.balance}::numeric - 1, ${w.version + 1}, now())`,
      ],
      "23514",
    );
  });
});

describe("wager transactions", () => {
  test("terminal transactions are immutable and never deleted", async () => {
    await expectRefused(`UPDATE wager_transactions SET status = 'REJECTED', failure_code = 'X', processed_at = NULL WHERE id = '${betId}'`, "23001");
    await expectRefused(`UPDATE wager_transactions SET updated_at = now() WHERE id = '${betId}'`, "23001");
    await expectRefused(`DELETE FROM wager_transactions WHERE id = '${betId}'`, "23001");
  });

  test("a PENDING transaction may be applied, but its requestId and payload never change", async () => {
    const cmd = wager(wallet, "BET", "1.00");
    expect(await h.app.intake.register(cmd, computeWagerPayloadHash(cmd), httpCtx())).toBe("registered");
    const [{ id }] = await pg.query(`SELECT id FROM wager_transactions WHERE idempotency_key = $1`, [cmd.idempotencyKey]).then((r) => r.rows);
    await expectRefused(`UPDATE wager_transactions SET request_id = 'forged' WHERE id = '${id}'`, "23001");
    await expectRefused(`UPDATE wager_transactions SET amount = 999 WHERE id = '${id}'`, "23001");
    // Leave it applied, so the global invariant of other suites sees a clean row.
    await h.app.submitWager.execute(cmd, httpCtx());
  });

  test("idempotency key and (providerId, externalTransactionId) are unique", async () => {
    const [bet] = await pg.query(`SELECT * FROM wager_transactions WHERE id = $1`, [betId]).then((r) => r.rows);
    const insert = (key: string, ext: string) => `
      INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
        player_id, round_id, game_id, kind, amount, currency, status, created_at, updated_at)
      VALUES ('${uuid()}', 'provider-a', '${ext}', '${key}', '${"c".repeat(64)}', '${wallet.id}', '${wallet.playerId}',
        'r', 'g', 'LOSS', 0, 'BRL', 'PENDING', now(), now())`;
    await expectRefused(insert(bet.idempotency_key, `other-${uuid()}`), "23505", "wt_idempotency_key_uq");
    await expectRefused(insert(`other-${uuid()}`, bet.external_transaction_id), "23505", "wt_provider_external_uq");
  });

  test("a transaction can be reversed at most once", async () => {
    // Triggers off (superuser, this session only) to isolate the partial unique index.
    const reversal = () => `
      INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
        player_id, round_id, game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id,
        status, created_at, updated_at, processed_at)
      VALUES ('${uuid()}', 'provider-a', 'rev-${uuid()}', 'rev-${uuid()}', '${"d".repeat(64)}', '${wallet.id}',
        '${wallet.playerId}', 'round-1', 'g', 'REFUND', 10, 'BRL', 'x', '${betId}', 'PROCESSED', now(), now(), now())`;
    await expectRefused(["SET LOCAL session_replication_role = replica", reversal(), reversal()], "23505", "wt_single_reversal_uq");
  });

  test("REFUND/ROLLBACK require a reference, OPENING is reserved to the internal provider", async () => {
    const row = (kind: string, provider: string, ref: string | null) => `
      INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
        player_id, round_id, game_id, kind, amount, currency, reference_external_transaction_id, status, created_at, updated_at)
      VALUES ('${uuid()}', '${provider}', '${uuid()}', '${uuid()}', '${"e".repeat(64)}', '${wallet.id}', '${wallet.playerId}',
        'r', 'g', '${kind}', 1, 'BRL', ${ref === null ? "NULL" : `'${ref}'`}, 'PENDING', now(), now())`;
    await expectRefused(row("REFUND", "provider-a", null), "23514", "wt_reference_required_ck");
    await expectRefused(row("ROLLBACK", "provider-a", null), "23514", "wt_reference_required_ck");
    await expectRefused(row("OPENING", "provider-a", null), "23514", "wt_opening_internal_ck");
  });
});

describe("outbox", () => {
  test("an unknown-wallet rejection is recorded once per key and never edited", async () => {
    const ghost = { id: uuid(), playerId: uuid() };
    const cmd = wager(ghost, "BET", "1.00");
    await h.app.submitWager.execute(cmd, httpCtx());
    const insert = (key: string, ext: string) =>
      `INSERT INTO unknown_wallet_rejections (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
         player_id, kind, failure_code, created_at)
       VALUES ('${uuid()}', 'provider-a', '${ext}', '${key}', '${"c".repeat(64)}', '${ghost.id}', '${ghost.playerId}', 'BET', 'WALLET_NOT_FOUND', now())`;
    await expectRefused(insert(cmd.idempotencyKey, `other-${uuid()}`), "23505", "uwr_idempotency_key_uq");
    await expectRefused(insert(`other-${uuid()}`, cmd.externalTransactionId), "23505", "uwr_provider_external_uq");
    await expectRefused(`UPDATE unknown_wallet_rejections SET kind = 'WIN' WHERE idempotency_key = '${cmd.idempotencyKey}'`, "23001");
    await expectRefused(`DELETE FROM unknown_wallet_rejections WHERE idempotency_key = '${cmd.idempotencyKey}'`, "23001");
  });

  test("a published event cannot be edited or unpublished", async () => {
    const id = uuid();
    await pg.query(
      `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, next_attempt_at, published_at)
       VALUES ($1, 'agg', 'Test', '{}', now(), now(), now())`,
      [id],
    );
    await expectRefused(`UPDATE outbox_messages SET published_at = NULL WHERE id = '${id}'`, "23001");
    await expectRefused(`UPDATE outbox_messages SET payload = '{"x":1}' WHERE id = '${id}'`, "23001");
  });
});
