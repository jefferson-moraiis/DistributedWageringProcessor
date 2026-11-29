import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Guarantees that cannot be expressed as plain CHECK/UNIQUE constraints:
 *
 * 1. the ledger is append-only (no UPDATE / DELETE / TRUNCATE);
 * 2. wager transactions are never deleted and never leave a terminal state;
 *    their identity and payload columns are immutable;
 * 3. wallets are never deleted; identity columns are immutable; `version`
 *    moves by exactly +1 when (and only when) the balance changes;
 * 4. balance <-> ledger correspondence, checked at COMMIT (deferred):
 *    - every balance change has the ledger entry for that version, going
 *      from the old balance to the new one;
 *    - every ledger entry matches the wallet state it produced and a
 *      PROCESSED, balance-affecting transaction with the same amount;
 *    - every PROCESSED balance-affecting transaction has its entry.
 *
 * Violations raise SQLSTATE 23001 (restrict_violation) for immutability and
 * 23514 (check_violation) for consistency, so they surface as constraint
 * errors, never silently.
 */
export class AddIntegrityGuards1764374520000 implements MigrationInterface {
  name = "AddIntegrityGuards1764374520000";

  async up(q: QueryRunner): Promise<void> {
    // ---- generic: refuse the operation --------------------------------------
    await q.query(`
      CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% on % is not allowed', TG_OP, TG_TABLE_NAME
          USING ERRCODE = 'restrict_violation';
      END $$
    `);

    // ---- 1. ledger is append-only -------------------------------------------
    await q.query(`
      CREATE TRIGGER ledger_entries_append_only
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION forbid_mutation()
    `);
    await q.query(`
      CREATE TRIGGER ledger_entries_no_truncate
        BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()
    `);

    // ---- 2. wager transactions ----------------------------------------------
    await q.query(`
      CREATE FUNCTION wager_transactions_guard_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
          RAISE EXCEPTION 'wager transaction % is % (terminal) and cannot change', OLD.id, OLD.status
            USING ERRCODE = 'restrict_violation';
        END IF;
        IF NEW.status = 'PENDING' AND OLD.status <> 'PENDING' THEN
          RAISE EXCEPTION 'wager transaction % cannot go back to PENDING', OLD.id
            USING ERRCODE = 'restrict_violation';
        END IF;
        IF (NEW.id, NEW.provider_id, NEW.external_transaction_id, NEW.idempotency_key, NEW.payload_hash,
            NEW.wallet_id, NEW.player_id, NEW.round_id, NEW.game_id, NEW.kind, NEW.amount, NEW.currency,
            NEW.reference_external_transaction_id, NEW.created_at)
           IS DISTINCT FROM
           (OLD.id, OLD.provider_id, OLD.external_transaction_id, OLD.idempotency_key, OLD.payload_hash,
            OLD.wallet_id, OLD.player_id, OLD.round_id, OLD.game_id, OLD.kind, OLD.amount, OLD.currency,
            OLD.reference_external_transaction_id, OLD.created_at) THEN
          RAISE EXCEPTION 'immutable columns of wager transaction % cannot change', OLD.id
            USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
      END $$
    `);
    await q.query(`
      CREATE TRIGGER wager_transactions_guard_update
        BEFORE UPDATE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION wager_transactions_guard_update()
    `);
    await q.query(`
      CREATE TRIGGER wager_transactions_no_delete
        BEFORE DELETE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION forbid_mutation()
    `);
    await q.query(`
      CREATE TRIGGER wager_transactions_no_truncate
        BEFORE TRUNCATE ON wager_transactions
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()
    `);

    // ---- 3. wallets -----------------------------------------------------------
    await q.query(`
      CREATE FUNCTION wallets_guard_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (NEW.id, NEW.player_id, NEW.currency, NEW.created_at)
           IS DISTINCT FROM (OLD.id, OLD.player_id, OLD.currency, OLD.created_at) THEN
          RAISE EXCEPTION 'immutable columns of wallet % cannot change', OLD.id
            USING ERRCODE = 'restrict_violation';
        END IF;
        IF NEW.balance <> OLD.balance AND NEW.version <> OLD.version + 1 THEN
          RAISE EXCEPTION 'wallet %: version must increment by exactly 1 when the balance changes', OLD.id
            USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.balance = OLD.balance AND NEW.version <> OLD.version THEN
          RAISE EXCEPTION 'wallet %: version may only change together with the balance', OLD.id
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$
    `);
    await q.query(`
      CREATE TRIGGER wallets_guard_update
        BEFORE UPDATE ON wallets
        FOR EACH ROW EXECUTE FUNCTION wallets_guard_update()
    `);
    await q.query(`
      CREATE TRIGGER wallets_no_delete
        BEFORE DELETE ON wallets
        FOR EACH ROW EXECUTE FUNCTION forbid_mutation()
    `);
    await q.query(`
      CREATE TRIGGER wallets_no_truncate
        BEFORE TRUNCATE ON wallets
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()
    `);

    // ---- 4a. balance change => matching ledger entry (checked at commit) -----
    await q.query(`
      CREATE FUNCTION wallets_require_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        expected_before numeric(20, 2);
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NEW.balance = 0 THEN
            RETURN NULL;
          END IF;
          expected_before := 0;
        ELSE
          IF NEW.balance = OLD.balance THEN
            RETURN NULL;
          END IF;
          expected_before := OLD.balance;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM wallet_ledger_entries e
           WHERE e.wallet_id = NEW.id
             AND e.wallet_version = NEW.version
             AND e.balance_before = expected_before
             AND e.balance_after = NEW.balance
        ) THEN
          RAISE EXCEPTION 'wallet % changed balance to % (version %) without a matching ledger entry',
            NEW.id, NEW.balance, NEW.version
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
      END $$
    `);
    await q.query(`
      CREATE CONSTRAINT TRIGGER wallets_require_ledger_entry
        AFTER INSERT OR UPDATE ON wallets
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION wallets_require_ledger_entry()
    `);

    // ---- 4b. ledger entry => matches wallet state and its transaction --------
    await q.query(`
      CREATE FUNCTION ledger_entries_check_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        w record;
        t record;
      BEGIN
        SELECT balance, version INTO w FROM wallets WHERE id = NEW.wallet_id;
        IF NOT FOUND OR w.balance <> NEW.balance_after OR w.version <> NEW.wallet_version THEN
          RAISE EXCEPTION 'ledger entry % does not match the state of wallet %', NEW.id, NEW.wallet_id
            USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.wallet_version = 1 AND (NEW.direction <> 'CREDIT' OR NEW.balance_before <> 0) THEN
          RAISE EXCEPTION 'the first ledger entry of wallet % must be the opening credit', NEW.wallet_id
            USING ERRCODE = 'check_violation';
        END IF;
        SELECT status, kind, amount, currency INTO t FROM wager_transactions WHERE id = NEW.transaction_id;
        IF NOT FOUND OR t.status <> 'PROCESSED' OR t.kind = 'LOSS'
           OR t.amount <> NEW.amount OR t.currency <> NEW.currency THEN
          RAISE EXCEPTION 'ledger entry % does not match a processed, balance-affecting transaction %',
            NEW.id, NEW.transaction_id
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$
    `);
    await q.query(`
      CREATE TRIGGER ledger_entries_check_consistency
        BEFORE INSERT ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION ledger_entries_check_consistency()
    `);

    // ---- 4c. processed balance-affecting transaction => ledger entry --------
    await q.query(`
      CREATE FUNCTION wager_transactions_require_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'PROCESSED' AND NEW.kind <> 'LOSS' AND NOT EXISTS (
          SELECT 1 FROM wallet_ledger_entries e
           WHERE e.transaction_id = NEW.id AND e.wallet_id = NEW.wallet_id
        ) THEN
          RAISE EXCEPTION 'processed transaction % has no ledger entry', NEW.id
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
      END $$
    `);
    await q.query(`
      CREATE CONSTRAINT TRIGGER wager_transactions_require_ledger_entry
        AFTER INSERT OR UPDATE ON wager_transactions
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION wager_transactions_require_ledger_entry()
    `);

    // ---- outbox: published events are never edited or "unpublished" ---------
    await q.query(`
      CREATE FUNCTION outbox_messages_guard_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (NEW.id, NEW.aggregate_id, NEW.event_type, NEW.payload, NEW.occurred_at)
           IS DISTINCT FROM (OLD.id, OLD.aggregate_id, OLD.event_type, OLD.payload, OLD.occurred_at) THEN
          RAISE EXCEPTION 'outbox message % content is immutable', OLD.id
            USING ERRCODE = 'restrict_violation';
        END IF;
        IF OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
          RAISE EXCEPTION 'outbox message % was already published', OLD.id
            USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
      END $$
    `);
    await q.query(`
      CREATE TRIGGER outbox_messages_guard_update
        BEFORE UPDATE ON outbox_messages
        FOR EACH ROW EXECUTE FUNCTION outbox_messages_guard_update()
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER outbox_messages_guard_update ON outbox_messages`);
    await q.query(`DROP FUNCTION outbox_messages_guard_update()`);
    await q.query(`DROP TRIGGER wager_transactions_require_ledger_entry ON wager_transactions`);
    await q.query(`DROP FUNCTION wager_transactions_require_ledger_entry()`);
    await q.query(`DROP TRIGGER ledger_entries_check_consistency ON wallet_ledger_entries`);
    await q.query(`DROP FUNCTION ledger_entries_check_consistency()`);
    await q.query(`DROP TRIGGER wallets_require_ledger_entry ON wallets`);
    await q.query(`DROP FUNCTION wallets_require_ledger_entry()`);
    await q.query(`DROP TRIGGER wallets_no_truncate ON wallets`);
    await q.query(`DROP TRIGGER wallets_no_delete ON wallets`);
    await q.query(`DROP TRIGGER wallets_guard_update ON wallets`);
    await q.query(`DROP FUNCTION wallets_guard_update()`);
    await q.query(`DROP TRIGGER wager_transactions_no_truncate ON wager_transactions`);
    await q.query(`DROP TRIGGER wager_transactions_no_delete ON wager_transactions`);
    await q.query(`DROP TRIGGER wager_transactions_guard_update ON wager_transactions`);
    await q.query(`DROP FUNCTION wager_transactions_guard_update()`);
    await q.query(`DROP TRIGGER ledger_entries_no_truncate ON wallet_ledger_entries`);
    await q.query(`DROP TRIGGER ledger_entries_append_only ON wallet_ledger_entries`);
    await q.query(`DROP FUNCTION forbid_mutation()`);
  }
}
