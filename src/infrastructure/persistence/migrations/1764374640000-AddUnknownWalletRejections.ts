import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Durable decision for requests that name a wallet that does not exist
 * (WALLET_NOT_FOUND). wager_transactions keeps its FK to wallets, so these
 * live in their own table, with the same idempotency guarantees: one row per
 * key and per provider transaction, immutable once written.
 */
export class AddUnknownWalletRejections1764374640000 implements MigrationInterface {
  name = "AddUnknownWalletRejections1764374640000";

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE unknown_wallet_rejections (
        id                      uuid         PRIMARY KEY,
        provider_id             varchar(64)  NOT NULL,
        external_transaction_id varchar(128) NOT NULL,
        idempotency_key         varchar(255) NOT NULL,
        payload_hash            char(64)     NOT NULL,
        -- the wallet named by the request; it does not exist, hence no FK
        wallet_id               uuid         NOT NULL,
        player_id               uuid         NOT NULL,
        kind                    varchar(16)  NOT NULL,
        failure_code            varchar(64)  NOT NULL,
        request_id              varchar(128),
        created_at              timestamptz  NOT NULL,
        CONSTRAINT uwr_kind_ck CHECK (kind IN ('BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        CONSTRAINT uwr_failure_code_ck CHECK (failure_code = 'WALLET_NOT_FOUND'),
        CONSTRAINT uwr_idempotency_key_uq UNIQUE (idempotency_key),
        CONSTRAINT uwr_provider_external_uq UNIQUE (provider_id, external_transaction_id)
      )
    `);
    await q.query(`
      CREATE TRIGGER unknown_wallet_rejections_immutable
        BEFORE UPDATE OR DELETE ON unknown_wallet_rejections
        FOR EACH ROW EXECUTE FUNCTION forbid_mutation()
    `);
    await q.query(`
      CREATE TRIGGER unknown_wallet_rejections_no_truncate
        BEFORE TRUNCATE ON unknown_wallet_rejections
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE unknown_wallet_rejections`);
  }
}
