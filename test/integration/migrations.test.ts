import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { DataSource } from "typeorm";
import { createDataSource } from "../../src/infrastructure/persistence/data-source";
import { ensureDatabase } from "../support/db";
import { TEST_ENV } from "../support/env";

/**
 * Migrations run against their own database so up/down/up can be exercised
 * without disturbing the schema the other suites use.
 */
const url = (() => {
  const u = new URL(TEST_ENV.databaseUrl);
  u.pathname = "/wagering_migrations_test";
  return u.toString();
})();

let ds: DataSource;

async function tables(): Promise<string[]> {
  const rows: { table_name: string }[] = await ds.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}

beforeAll(async () => {
  await ensureDatabase(url);
  const admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await admin.end();
  ds = createDataSource({ url, poolSize: 2, lockTimeoutMs: 5_000, statementTimeoutMs: 30_000, applicationName: "migrations-test" });
  await ds.initialize();
});

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
});

describe("migrations", () => {
  test("apply, revert completely and apply again", async () => {
    const applied = await ds.runMigrations({ transaction: "each" });
    expect(applied.map((m) => m.name)).toEqual([
      "CreateFinancialCore1764374400000",
      "CreateMessaging1764374460000",
      "AddIntegrityGuards1764374520000",
      "AddRequestTracking1764374580000",
      "AddUnknownWalletRejections1764374640000",
    ]);
    expect(await tables()).toEqual([
      "inbox_messages",
      "outbox_messages",
      "schema_migrations",
      "unknown_wallet_rejections",
      "wager_transactions",
      "wallet_ledger_entries",
      "wallets",
    ]);
    expect(await ds.showMigrations()).toBe(false);
    const [column] = await ds.query(
      `SELECT data_type FROM information_schema.columns WHERE table_name = 'wager_transactions' AND column_name = 'request_id'`,
    );
    expect(column).toEqual({ data_type: "character varying" });

    for (let i = 0; i < applied.length; i++) await ds.undoLastMigration({ transaction: "each" });
    expect(await tables()).toEqual(["schema_migrations"]);
    const functions: unknown[] = await ds.query(
      `SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'`,
    );
    expect(functions).toEqual([]);

    const reapplied = await ds.runMigrations({ transaction: "each" });
    expect(reapplied).toHaveLength(applied.length);
    expect(await ds.showMigrations()).toBe(false);
  });
});
