import { expect } from "bun:test";
import { Client } from "pg";
import { DataSource } from "typeorm";
import { createDataSource } from "../../src/infrastructure/persistence/data-source";
import { TEST_ENV } from "./env";

let migrated = false;

export async function ensureDatabase(url = TEST_ENV.databaseUrl): Promise<void> {
  const name = new URL(url).pathname.slice(1);
  const admin = new Client({ connectionString: TEST_ENV.adminDatabaseUrl });
  await admin.connect();
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
}

export function testDataSource(overrides: Partial<Parameters<typeof createDataSource>[0]> = {}): DataSource {
  return createDataSource({
    url: TEST_ENV.databaseUrl,
    poolSize: 20,
    lockTimeoutMs: 5_000,
    statementTimeoutMs: 30_000,
    applicationName: "wagering-tests",
    ...overrides,
  });
}

/**
 * Fresh schema built by the real migrations, once per test process. Test
 * files never clean data afterwards: every test uses its own wallets and ids,
 * which is also what lets the global invariant run over the whole database.
 */
export async function resetDatabaseOnce(): Promise<void> {
  if (migrated) return;
  await ensureDatabase();
  const client = new Client({ connectionString: TEST_ENV.databaseUrl });
  await client.connect();
  await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await client.end();
  const ds = testDataSource({ poolSize: 2 });
  await ds.initialize();
  await ds.runMigrations({ transaction: "each" });
  await ds.destroy();
  migrated = true;
}

export async function startDataSource(overrides: Partial<Parameters<typeof createDataSource>[0]> = {}): Promise<DataSource> {
  await resetDatabaseOnce();
  const ds = testDataSource(overrides);
  await ds.initialize();
  return ds;
}

/**
 * The invariant every test ends with:
 *   wallet.balance == balance rebuilt from the ledger, for every wallet,
 * plus: the last entry's balance_after equals the balance, every entry chains
 * to the previous one (versions 1..n, balance_before = previous balance_after),
 * and every PROCESSED balance-affecting transaction has exactly one entry.
 */
export async function assertGlobalLedgerInvariant(ds: DataSource): Promise<void> {
  const mismatched = await ds.query(`
    SELECT w.id, w.balance::text AS stored, COALESCE(l.total, 0)::text AS rebuilt
      FROM wallets w
      LEFT JOIN (
        SELECT wallet_id, sum(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END) AS total
          FROM wallet_ledger_entries GROUP BY wallet_id
      ) l ON l.wallet_id = w.id
     WHERE w.balance <> COALESCE(l.total, 0)`);
  expect(mismatched).toEqual([]);

  const lastEntryMismatch = await ds.query(`
    SELECT w.id FROM wallets w
      JOIN LATERAL (
        SELECT balance_after, wallet_version FROM wallet_ledger_entries e
         WHERE e.wallet_id = w.id ORDER BY wallet_version DESC LIMIT 1
      ) last ON true
     WHERE last.balance_after <> w.balance OR last.wallet_version <> w.version`);
  expect(lastEntryMismatch).toEqual([]);

  // Every entry continues the previous one: versions 1, 2, 3... with no gap,
  // and balance_before equal to the previous balance_after (TST-01).
  const brokenChain = await ds.query(`
    SELECT wallet_id, wallet_version FROM (
      SELECT wallet_id, wallet_version, balance_before,
             lag(balance_after)  OVER (PARTITION BY wallet_id ORDER BY wallet_version) AS prev_after,
             row_number()        OVER (PARTITION BY wallet_id ORDER BY wallet_version) AS position
        FROM wallet_ledger_entries
    ) e
     WHERE e.wallet_version <> e.position
        OR (e.prev_after IS NOT NULL AND e.balance_before <> e.prev_after)
        OR (e.prev_after IS NULL AND e.balance_before <> 0)`);
  expect(brokenChain).toEqual([]);

  const orphanProcessed = await ds.query(`
    SELECT t.id FROM wager_transactions t
     WHERE t.status = 'PROCESSED' AND t.kind <> 'LOSS'
       AND (SELECT count(*) FROM wallet_ledger_entries e WHERE e.transaction_id = t.id) <> 1`);
  expect(orphanProcessed).toEqual([]);

  const entriesWithoutEffect = await ds.query(`
    SELECT e.id FROM wallet_ledger_entries e
      JOIN wager_transactions t ON t.id = e.transaction_id
     WHERE t.status <> 'PROCESSED' OR t.kind = 'LOSS'`);
  expect(entriesWithoutEffect).toEqual([]);
}

export interface WalletSnapshot {
  balance: string;
  version: number;
  entries: number;
  debits: number;
  credits: number;
}

export async function walletSnapshot(ds: DataSource, walletId: string): Promise<WalletSnapshot> {
  const [row] = await ds.query(
    `SELECT w.balance::text AS balance, w.version,
            (SELECT count(*)::int FROM wallet_ledger_entries e WHERE e.wallet_id = w.id) AS entries,
            (SELECT count(*)::int FROM wallet_ledger_entries e WHERE e.wallet_id = w.id AND direction = 'DEBIT') AS debits,
            (SELECT count(*)::int FROM wallet_ledger_entries e WHERE e.wallet_id = w.id AND direction = 'CREDIT') AS credits
       FROM wallets w WHERE w.id = $1`,
    [walletId],
  );
  return row as WalletSnapshot;
}
