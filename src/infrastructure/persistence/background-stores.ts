import { DataSource } from "typeorm";
import {
  OutboxStore,
  PendingReferenceClaim,
  PendingReferenceQueue,
  ReconciliationReader,
  ReconciliationRow,
} from "../../application/ports";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { OutboxMessageRecord } from "./entities";
import { recordToOutbox } from "./mappers";
import { translateDatabaseError } from "./pg-errors";
import { sql } from "./typeorm-repositories";

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw translateDatabaseError(error);
  }
}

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

  claimDue(limit: number, leaseMs: number): Promise<PendingReferenceClaim[]> {
    return guarded(() =>
      this.dataSource.transaction(async (m) => {
        const { rows } = await sql<{ id: string; wallet_id: string }>(
          m,
          `UPDATE wager_transactions t
              SET next_reference_attempt_at = clock_timestamp() + make_interval(secs => $2::double precision / 1000)
            WHERE t.id IN (
              SELECT id FROM wager_transactions
               WHERE status = 'PENDING_REFERENCE' AND next_reference_attempt_at <= clock_timestamp()
               ORDER BY next_reference_attempt_at
               LIMIT $1
               FOR UPDATE SKIP LOCKED)
          RETURNING t.id, t.wallet_id`,
          [limit, leaseMs],
        );
        return rows.map((r) => ({ transactionId: r.id, walletId: r.wallet_id }));
      }),
    );
  }
}

interface OutboxRow {
  id: string;
  seq: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: Date;
  attempts: number;
  next_attempt_at: Date;
  published_at: Date | null;
}

/**
 * Outbox access for publishers. Several publishers (in several instances)
 * can run at once: `claimDue` hands each one a disjoint batch through
 * FOR UPDATE SKIP LOCKED plus a time-bounded lease. A publisher that dies
 * mid-batch loses its lease and the rows are claimed again by someone else,
 * so an event can be published twice (at-least-once) but never lost.
 */
export class PgOutboxStore implements OutboxStore {
  constructor(private readonly dataSource: DataSource) {}

  claimDue(owner: string, limit: number, leaseMs: number): Promise<OutboxMessage[]> {
    return guarded(() =>
      this.dataSource.transaction(async (m) => {
        const { rows } = await sql<OutboxRow>(
          m,
          `UPDATE outbox_messages o
              SET locked_by = $1,
                  locked_until = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
            WHERE o.id IN (
              SELECT id FROM outbox_messages
               WHERE published_at IS NULL
                 AND next_attempt_at <= clock_timestamp()
                 AND (locked_until IS NULL OR locked_until < clock_timestamp())
               ORDER BY seq
               LIMIT $2
               FOR UPDATE SKIP LOCKED)
          RETURNING o.id, o.aggregate_id, o.event_type, o.payload, o.occurred_at, o.attempts,
                    o.next_attempt_at, o.published_at, o.seq`,
          [owner, limit, leaseMs],
        );
        // RETURNING does not keep the subquery order: restore creation order.
        return rows
          .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1))
          .map((r) =>
            recordToOutbox({
              id: r.id,
              aggregateId: r.aggregate_id,
              eventType: r.event_type,
              payload: r.payload,
              occurredAt: r.occurred_at,
              attempts: r.attempts,
              nextAttemptAt: r.next_attempt_at,
              publishedAt: r.published_at,
            } as OutboxMessageRecord),
          );
      }),
    );
  }

  async markPublished(ids: string[], at: Date): Promise<void> {
    if (ids.length === 0) return;
    await guarded(() =>
      sql(
        this.dataSource.manager,
        `UPDATE outbox_messages
            SET published_at = $2, attempts = attempts + 1, locked_by = NULL, locked_until = NULL, last_error = NULL
          WHERE id = ANY($1::uuid[]) AND published_at IS NULL`,
        [ids, at],
      ),
    );
  }

  async reschedule(message: OutboxMessage, error: string): Promise<void> {
    await guarded(() =>
      sql(
        this.dataSource.manager,
        `UPDATE outbox_messages
            SET attempts = $2, next_attempt_at = $3, locked_by = NULL, locked_until = NULL, last_error = $4
          WHERE id = $1 AND published_at IS NULL`,
        [message.id, message.attempts, message.nextAttemptAt, error.slice(0, 1000)],
      ),
    );
  }

  async backlog(): Promise<{ pending: number; oldestAgeSeconds: number }> {
    const { rows } = await guarded(() =>
      sql<{ pending: string; oldest: string | null }>(
        this.dataSource.manager,
        `SELECT count(*)::text AS pending,
                EXTRACT(EPOCH FROM (clock_timestamp() - min(occurred_at)))::text AS oldest
           FROM outbox_messages WHERE published_at IS NULL`,
      ),
    );
    const row = rows[0];
    return { pending: Number(row?.pending ?? 0), oldestAgeSeconds: row?.oldest ? Number(row.oldest) : 0 };
  }
}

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
