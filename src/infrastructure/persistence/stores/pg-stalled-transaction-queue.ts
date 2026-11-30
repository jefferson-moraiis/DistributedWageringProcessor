import { DataSource } from "typeorm";
import { StalledTransactionQueue, TransactionClaim } from "../../../application/ports";
import { sql } from "../typeorm-repositories";
import { guarded } from "./guarded";
import { ClaimRow, toClaim } from "./transaction-claim";

/**
 * Transactions left PENDING: registered at intake, never applied because the
 * request was interrupted (process killed, connection lost) after the intake
 * commit. The claim bumps updated_at, which works as a lease: the row is not
 * stalled again until another `stalledAfterMs` passes. Locks only transaction
 * rows, like the pending-reference claim, so it cannot deadlock with submit.
 */
export class PgStalledTransactionQueue implements StalledTransactionQueue {
  constructor(private readonly dataSource: DataSource) {}

  claimStalled(limit: number, stalledAfterMs: number): Promise<TransactionClaim[]> {
    return guarded(() =>
      this.dataSource.transaction(async (m) => {
        const { rows } = await sql<ClaimRow>(
          m,
          `UPDATE wager_transactions t
              SET updated_at = clock_timestamp()
            WHERE t.id IN (
              SELECT id FROM wager_transactions
               WHERE status = 'PENDING'
                 AND updated_at < clock_timestamp() - make_interval(secs => $2::double precision / 1000)
               ORDER BY updated_at
               LIMIT $1
               FOR UPDATE SKIP LOCKED)
          RETURNING t.id, t.wallet_id, t.request_id`,
          [limit, stalledAfterMs],
        );
        return rows.map(toClaim);
      }),
    );
  }

  async pendingIntake(): Promise<{ pending: number; oldestAgeSeconds: number }> {
    const { rows } = await guarded(() =>
      sql<{ pending: string; oldest: string | null }>(
        this.dataSource.manager,
        `SELECT count(*)::text AS pending,
                EXTRACT(EPOCH FROM (clock_timestamp() - min(created_at)))::text AS oldest
           FROM wager_transactions WHERE status = 'PENDING'`,
      ),
    );
    const row = rows[0];
    return { pending: Number(row?.pending ?? 0), oldestAgeSeconds: row?.oldest ? Number(row.oldest) : 0 };
  }
}
