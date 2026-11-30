import { DataSource } from "typeorm";
import { IntakeResult, WagerIntakeStore } from "../../../application/ports";
import { WagerTransaction } from "../../../domain/wagering/wager-transaction";
import { transactionToRecord } from "../mappers";
import { sql } from "../typeorm-repositories";
import { guarded } from "./guarded";

/**
 * Intake in ONE autocommit statement (one round trip, one commit):
 *
 *   INSERT ... SELECT ... WHERE EXISTS (wallet) ON CONFLICT DO NOTHING
 *
 * - no conflict target: either unique constraint (idempotency key, provider +
 *   external id) means "already registered" — concurrent duplicates never fail;
 * - the FK check takes FOR KEY SHARE on the wallet, which does not conflict
 *   with the writers' FOR NO KEY UPDATE, so intake never waits for a hot wallet;
 * - wallets are never deleted (trigger), so EXISTS cannot go stale before the FK check.
 *
 * Only when nothing was inserted, a second read tells a missing wallet from a taken key.
 */
export class PgWagerIntakeStore implements WagerIntakeStore {
  constructor(private readonly dataSource: DataSource) {}

  async registerPending(tx: WagerTransaction): Promise<IntakeResult> {
    const r = transactionToRecord(tx);
    const { rows } = await guarded(() =>
      sql<{ id: string }>(
        this.dataSource.manager,
        `INSERT INTO wager_transactions (
           id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
           round_id, game_id, kind, amount, currency, reference_external_transaction_id, status,
           reference_attempts, created_at, updated_at, request_id)
         SELECT $1, $2::varchar, $3::varchar, $4::varchar, $5, $6::uuid, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18
          WHERE EXISTS (SELECT 1 FROM wallets WHERE id = $6::uuid)
            -- a key already decided as WALLET_NOT_FOUND stays decided (IDEM-01)
            AND NOT EXISTS (SELECT 1 FROM unknown_wallet_rejections
                             WHERE idempotency_key = $4::varchar
                                OR (provider_id = $2::varchar AND external_transaction_id = $3::varchar))
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [
          r.id,
          r.providerId,
          r.externalTransactionId,
          r.idempotencyKey,
          r.payloadHash,
          r.walletId,
          r.playerId,
          r.roundId,
          r.gameId,
          r.kind,
          r.amount,
          r.currency,
          r.referenceExternalTransactionId,
          r.status,
          r.referenceAttempts,
          r.createdAt,
          r.updatedAt,
          r.requestId,
        ],
      ),
    );
    if (rows.length === 1) return "registered";
    const { rows: wallet } = await guarded(() => sql(this.dataSource.manager, `SELECT 1 FROM wallets WHERE id = $1`, [r.walletId]));
    return wallet.length ? "already-registered" : "unknown-wallet";
  }
}
