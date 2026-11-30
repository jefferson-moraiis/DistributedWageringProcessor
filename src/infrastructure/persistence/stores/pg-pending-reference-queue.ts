import { DataSource } from "typeorm";
import { PendingReferenceQueue, TransactionClaim } from "../../../application/ports";
import { sql } from "../typeorm-repositories";
import { guarded } from "./guarded";
import { ClaimRow, toClaim } from "./transaction-claim";

/**
 * Leases due PENDING_REFERENCE rows. The claim pushes next_reference_attempt_at
 * forward by the lease, so another instance will not pick the same row; if the
 * claimer dies, the row becomes due again when the lease ends.
 *
 * This short transaction locks only transaction rows (no wallet), so it can
 * never deadlock with the submit path (wallet -> transaction rows).
 */
export class PgPendingReferenceQueue implements PendingReferenceQueue {
  constructor(private readonly dataSource: DataSource) {}

  claimDue(limit: number, leaseMs: number): Promise<TransactionClaim[]> {
    return guarded(() =>
      this.dataSource.transaction(async (m) => {
        const { rows } = await sql<ClaimRow>(
          m,
          `UPDATE wager_transactions t
              SET next_reference_attempt_at = clock_timestamp() + make_interval(secs => $2::double precision / 1000)
            WHERE t.id IN (
              SELECT id FROM wager_transactions
               WHERE status = 'PENDING_REFERENCE' AND next_reference_attempt_at <= clock_timestamp()
               ORDER BY next_reference_attempt_at
               LIMIT $1
               FOR UPDATE SKIP LOCKED)
          RETURNING t.id, t.wallet_id, t.request_id`,
          [limit, leaseMs],
        );
        return rows.map(toClaim);
      }),
    );
  }
}
