import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Request tracking and intake status.
 *
 * - `request_id`: end-to-end id of the request (HTTP X-Request-Id or the SQS
 *   messageId) that brought the transaction in. Immutable, like the payload.
 * - transactions are now persisted as PENDING at intake, before they are
 *   applied. `wt_stalled_pending_ix` serves the worker that finishes the ones
 *   left PENDING by an interrupted request.
 */
export class AddRequestTracking1764374580000 implements MigrationInterface {
  name = "AddRequestTracking1764374580000";

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE wager_transactions ADD COLUMN request_id varchar(128)`);
    await q.query(`CREATE INDEX wt_request_id_ix ON wager_transactions (request_id) WHERE request_id IS NOT NULL`);
    await q.query(`CREATE INDEX wt_stalled_pending_ix ON wager_transactions (updated_at) WHERE status = 'PENDING'`);
    await q.query(guardFunction(true));
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(guardFunction(false));
    await q.query(`DROP INDEX wt_stalled_pending_ix`);
    await q.query(`DROP INDEX wt_request_id_ix`);
    await q.query(`ALTER TABLE wager_transactions DROP COLUMN request_id`);
  }
}

/** The update guard of AddIntegrityGuards, with request_id among the immutable columns when `withRequestId`. */
function guardFunction(withRequestId: boolean): string {
  const cols = (alias: "NEW" | "OLD") =>
    [
      "id",
      "provider_id",
      "external_transaction_id",
      "idempotency_key",
      "payload_hash",
      "wallet_id",
      "player_id",
      "round_id",
      "game_id",
      "kind",
      "amount",
      "currency",
      "reference_external_transaction_id",
      "created_at",
      ...(withRequestId ? ["request_id"] : []),
    ]
      .map((c) => `${alias}.${c}`)
      .join(", ");
  return `
    CREATE OR REPLACE FUNCTION wager_transactions_guard_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
        RAISE EXCEPTION 'wager transaction % is % (terminal) and cannot change', OLD.id, OLD.status
          USING ERRCODE = 'restrict_violation';
      END IF;
      IF NEW.status = 'PENDING' AND OLD.status <> 'PENDING' THEN
        RAISE EXCEPTION 'wager transaction % cannot go back to PENDING', OLD.id
          USING ERRCODE = 'restrict_violation';
      END IF;
      IF (${cols("NEW")}) IS DISTINCT FROM (${cols("OLD")}) THEN
        RAISE EXCEPTION 'immutable columns of wager transaction % cannot change', OLD.id
          USING ERRCODE = 'restrict_violation';
      END IF;
      RETURN NEW;
    END $$
  `;
}
