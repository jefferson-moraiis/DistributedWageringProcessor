import { DataSource } from "typeorm";

/**
 * Least-privilege role for the running service (DB-01). Migrations run as the
 * schema owner; the service connects as this role, which can only do what the
 * code does:
 *
 *   wallets, wager_transactions, outbox_messages      SELECT, INSERT, UPDATE
 *   wallet_ledger_entries, inbox_messages,
 *   unknown_wallet_rejections                          SELECT, INSERT
 *   sequences                                          USAGE, SELECT
 *
 * No DELETE, TRUNCATE, DDL, ownership, superuser or SET session_replication_role
 * (which would skip the triggers). Idempotent: run it after every migration.
 */
const WRITE_ONCE = ["wallet_ledger_entries", "inbox_messages", "unknown_wallet_rejections"];
const MUTABLE = ["wallets", "wager_transactions", "outbox_messages"];
const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

export async function grantRuntimeRole(ds: DataSource, role: string, password: string): Promise<void> {
  if (!ROLE.test(role)) throw new Error(`invalid role name ${role}`);
  const quotedPassword = `'${password.replace(/'/g, "''")}'`;
  await ds.transaction(async (m) => {
    await m.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
          CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        END IF;
      END $$`);
    await m.query(`ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${quotedPassword}`);
    await m.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
    await m.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await m.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await m.query(`GRANT SELECT, INSERT, UPDATE ON ${MUTABLE.join(", ")} TO ${role}`);
    await m.query(`GRANT SELECT, INSERT ON ${WRITE_ONCE.join(", ")} TO ${role}`);
    await m.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  });
}
