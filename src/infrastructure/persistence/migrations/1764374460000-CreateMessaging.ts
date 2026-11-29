import { MigrationInterface, QueryRunner } from "typeorm";

/** Persistent inbox (consumer dedup) and transactional outbox. */
export class CreateMessaging1764374460000 implements MigrationInterface {
  name = "CreateMessaging1764374460000";

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE inbox_messages (
        consumer_name  varchar(128) NOT NULL,
        message_id     varchar(256) NOT NULL,
        payload_hash   char(64)     NOT NULL,
        received_at    timestamptz  NOT NULL,
        processed_at   timestamptz,
        CONSTRAINT inbox_messages_pk PRIMARY KEY (consumer_name, message_id)
      )
    `);

    await q.query(`
      CREATE TABLE outbox_messages (
        id               uuid          PRIMARY KEY,           -- = eventId
        seq              bigint        GENERATED ALWAYS AS IDENTITY,
        aggregate_id     varchar(256)  NOT NULL,
        event_type       varchar(128)  NOT NULL,
        payload          jsonb         NOT NULL,
        occurred_at      timestamptz   NOT NULL,
        attempts         integer       NOT NULL DEFAULT 0,
        next_attempt_at  timestamptz   NOT NULL,
        published_at     timestamptz,
        locked_by        varchar(128),
        locked_until     timestamptz,
        last_error       varchar(1024),
        CONSTRAINT outbox_attempts_ck CHECK (attempts >= 0),
        CONSTRAINT outbox_seq_uq UNIQUE (seq)
      )
    `);
    // Publisher claim query: unpublished rows in creation order (ORDER BY seq).
    // Partial, so it only ever holds the backlog, never the published history.
    await q.query(`
      CREATE INDEX outbox_unpublished_ix
        ON outbox_messages (seq)
        WHERE published_at IS NULL
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE outbox_messages`);
    await q.query(`DROP TABLE inbox_messages`);
  }
}
