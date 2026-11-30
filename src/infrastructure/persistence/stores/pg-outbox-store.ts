import { DataSource } from "typeorm";
import { OutboxStore } from "../../../application/ports";
import { OutboxMessage } from "../../../domain/messaging/outbox-message";
import { OutboxMessageRecord } from "../entities";
import { recordToOutbox } from "../mappers";
import { sql } from "../typeorm-repositories";
import { guarded } from "./guarded";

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
