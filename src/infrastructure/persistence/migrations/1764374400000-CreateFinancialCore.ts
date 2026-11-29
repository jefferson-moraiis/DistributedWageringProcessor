import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Wallets, wager transactions and the ledger, with every uniqueness and
 * non-negativity guarantee expressed as a constraint.
 */
export class CreateFinancialCore1764374400000 implements MigrationInterface {
  name = "CreateFinancialCore1764374400000";

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE wallets (
        id          uuid           PRIMARY KEY,
        player_id   uuid           NOT NULL,
        currency    char(3)        NOT NULL,
        balance     numeric(20, 2) NOT NULL,
        version     integer        NOT NULL,
        created_at  timestamptz    NOT NULL,
        updated_at  timestamptz    NOT NULL,
        CONSTRAINT wallets_currency_format_ck     CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT wallets_balance_non_negative_ck CHECK (balance >= 0),
        CONSTRAINT wallets_version_positive_ck     CHECK (version >= 1),
        -- at most one wallet per player and currency
        CONSTRAINT wallets_player_currency_uq      UNIQUE (player_id, currency),
        -- target of the ledger's composite FK (ledger currency = wallet currency)
        CONSTRAINT wallets_id_currency_uq          UNIQUE (id, currency)
      )
    `);

    await q.query(`
      CREATE TABLE wager_transactions (
        id                                uuid           PRIMARY KEY,
        provider_id                       varchar(64)    NOT NULL,
        external_transaction_id           varchar(128)   NOT NULL,
        idempotency_key                   varchar(255)   NOT NULL,
        payload_hash                      char(64)       NOT NULL,
        wallet_id                         uuid           NOT NULL REFERENCES wallets (id),
        player_id                         uuid           NOT NULL,
        round_id                          varchar(128)   NOT NULL,
        game_id                           varchar(128)   NOT NULL,
        kind                              varchar(16)    NOT NULL,
        amount                            numeric(20, 2) NOT NULL,
        currency                          char(3)        NOT NULL,
        reference_external_transaction_id varchar(128),
        reference_transaction_id          uuid           REFERENCES wager_transactions (id),
        status                            varchar(20)    NOT NULL,
        failure_code                      varchar(64),
        observed_balance                  numeric(20, 2),
        -- the wallet's currency, which differs from "currency" on a CURRENCY_MISMATCH rejection
        observed_balance_currency         char(3),
        reference_attempts                integer        NOT NULL DEFAULT 0,
        next_reference_attempt_at         timestamptz,
        created_at                        timestamptz    NOT NULL,
        updated_at                        timestamptz    NOT NULL,
        processed_at                      timestamptz,

        CONSTRAINT wt_kind_ck   CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        CONSTRAINT wt_status_ck CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        CONSTRAINT wt_currency_format_ck CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT wt_amount_non_negative_ck CHECK (amount >= 0),
        CONSTRAINT wt_amount_positive_unless_loss_ck CHECK (kind = 'LOSS' OR amount > 0),
        CONSTRAINT wt_observed_balance_non_negative_ck CHECK (observed_balance IS NULL OR observed_balance >= 0),
        CONSTRAINT wt_observed_balance_currency_ck
          CHECK ((observed_balance IS NULL) = (observed_balance_currency IS NULL)),
        CONSTRAINT wt_reference_attempts_ck CHECK (reference_attempts >= 0),
        CONSTRAINT wt_reference_required_ck
          CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT wt_no_reference_ck
          CHECK (kind NOT IN ('BET', 'OPENING') OR reference_external_transaction_id IS NULL),
        CONSTRAINT wt_processed_at_ck CHECK ((status = 'PROCESSED') = (processed_at IS NOT NULL)),
        CONSTRAINT wt_failure_code_ck CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
        CONSTRAINT wt_pending_reference_schedule_ck
          CHECK (status <> 'PENDING_REFERENCE' OR next_reference_attempt_at IS NOT NULL),
        CONSTRAINT wt_opening_internal_ck CHECK ((kind = 'OPENING') = (provider_id = 'internal')),

        -- idempotency: the header is the source of truth
        CONSTRAINT wt_idempotency_key_uq UNIQUE (idempotency_key),
        -- a provider transaction exists once, whatever key it came with
        CONSTRAINT wt_provider_external_uq UNIQUE (provider_id, external_transaction_id),
        -- target of the ledger's composite FK (ledger wallet = transaction wallet)
        CONSTRAINT wt_id_wallet_uq UNIQUE (id, wallet_id)
      )
    `);

    // A transaction can be reversed (REFUND or ROLLBACK) at most once.
    await q.query(`
      CREATE UNIQUE INDEX wt_single_reversal_uq
        ON wager_transactions (reference_transaction_id)
        WHERE kind IN ('REFUND', 'ROLLBACK') AND status = 'PROCESSED'
    `);
    // Pending-reference worker: due items.
    await q.query(`
      CREATE INDEX wt_pending_reference_due_ix
        ON wager_transactions (next_reference_attempt_at)
        WHERE status = 'PENDING_REFERENCE'
    `);
    // Waking dependents up when their reference arrives.
    await q.query(`
      CREATE INDEX wt_pending_by_reference_ix
        ON wager_transactions (provider_id, reference_external_transaction_id)
        WHERE status = 'PENDING_REFERENCE'
    `);
    await q.query(`CREATE INDEX wt_wallet_created_ix ON wager_transactions (wallet_id, created_at)`);

    await q.query(`
      CREATE TABLE wallet_ledger_entries (
        id              uuid           PRIMARY KEY,
        wallet_id       uuid           NOT NULL,
        transaction_id  uuid           NOT NULL,
        direction       varchar(6)     NOT NULL,
        amount          numeric(20, 2) NOT NULL,
        currency        char(3)        NOT NULL,
        balance_before  numeric(20, 2) NOT NULL,
        balance_after   numeric(20, 2) NOT NULL,
        wallet_version  integer        NOT NULL,
        created_at      timestamptz    NOT NULL,

        CONSTRAINT le_direction_ck CHECK (direction IN ('DEBIT', 'CREDIT')),
        CONSTRAINT le_amount_positive_ck CHECK (amount > 0),
        CONSTRAINT le_balances_non_negative_ck CHECK (balance_before >= 0 AND balance_after >= 0),
        CONSTRAINT le_wallet_version_ck CHECK (wallet_version >= 1),
        CONSTRAINT le_arithmetic_ck CHECK (
          (direction = 'CREDIT' AND balance_after = balance_before + amount) OR
          (direction = 'DEBIT'  AND balance_after = balance_before - amount)
        ),
        CONSTRAINT le_wallet_currency_fk FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency),
        CONSTRAINT le_transaction_wallet_fk FOREIGN KEY (transaction_id, wallet_id)
          REFERENCES wager_transactions (id, wallet_id),
        -- a financial transaction produces at most one entry per wallet
        CONSTRAINT le_transaction_wallet_uq UNIQUE (transaction_id, wallet_id),
        -- one entry per wallet version: two writers can never both move from version N to N+1
        CONSTRAINT le_wallet_version_uq UNIQUE (wallet_id, wallet_version)
      )
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE wallet_ledger_entries`);
    await q.query(`DROP TABLE wager_transactions`);
    await q.query(`DROP TABLE wallets`);
  }
}
