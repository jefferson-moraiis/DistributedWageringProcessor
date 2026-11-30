import { DataSource } from "typeorm";
import { ReconciliationReader, ReconciliationRow } from "../../../application/ports";
import { sql } from "../typeorm-repositories";
import { guarded } from "./guarded";

/** Single statement, single snapshot (READ COMMITTED): no lock needed for a consistent view. */
export class PgReconciliationReader implements ReconciliationReader {
  constructor(private readonly dataSource: DataSource) {}

  async read(walletId: string): Promise<ReconciliationRow | undefined> {
    const { rows } = await guarded(() =>
      sql<{
        currency: string;
        stored: string;
        version: number;
        calculated: string;
        entries: number;
        chain_breaks: number;
        version_gaps: number;
        last_balance_after: string | null;
        last_version: number | null;
      }>(
        this.dataSource.manager,
        `WITH e AS (
           SELECT wallet_version, direction, amount, balance_before, balance_after,
                  lag(balance_after)  OVER (ORDER BY wallet_version) AS prev_after,
                  lag(wallet_version) OVER (ORDER BY wallet_version) AS prev_version
             FROM wallet_ledger_entries
            WHERE wallet_id = $1
         )
         SELECT w.currency,
                w.balance::text AS stored,
                w.version,
                COALESCE((SELECT sum(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END) FROM e), 0)::numeric(20, 2)::text
                  AS calculated,
                (SELECT count(*) FROM e)::int AS entries,
                (SELECT count(*) FROM e WHERE prev_after IS NOT NULL AND balance_before <> prev_after)::int AS chain_breaks,
                (SELECT count(*) FROM e WHERE prev_version IS NOT NULL AND wallet_version <> prev_version + 1)::int
                  AS version_gaps,
                (SELECT balance_after::text FROM e ORDER BY wallet_version DESC LIMIT 1) AS last_balance_after,
                (SELECT max(wallet_version) FROM e) AS last_version
           FROM wallets w
          WHERE w.id = $1`,
        [walletId],
      ),
    );
    const r = rows[0];
    if (!r) return undefined;
    return {
      walletId,
      currency: r.currency,
      storedBalance: r.stored,
      walletVersion: r.version,
      calculatedBalance: r.calculated,
      entries: r.entries,
      chainBreaks: r.chain_breaks,
      versionGaps: r.version_gaps,
      lastBalanceAfter: r.last_balance_after,
      lastVersion: r.last_version,
    };
  }
}
