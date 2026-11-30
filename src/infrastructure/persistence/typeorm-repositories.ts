import { EntityManager } from "typeorm";
import { ConcurrencyConflictError, WalletAlreadyExistsError } from "../../application/errors";
import {
  InboxRepository,
  LedgerRepository,
  Metrics,
  OutboxRepository,
  ReadScope,
  TransactionScope,
  UnknownWalletRejectionRepository,
  WagerTransactionRepository,
  WalletRepository,
} from "../../application/ports";
import { WalletLedgerEntry } from "../../domain/ledger/wallet-ledger-entry";
import { InboxMessage } from "../../domain/messaging/inbox-message";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { UnknownWalletRejection } from "../../domain/wagering/unknown-wallet-rejection";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";
import {
  InboxMessageSchema,
  LedgerEntrySchema,
  OutboxMessageSchema,
  UnknownWalletRejectionSchema,
  WagerTransactionRecord,
  WagerTransactionSchema,
  WalletRecord,
  WalletSchema,
} from "./entities";
import {
  inboxToRecord,
  ledgerToRecord,
  outboxToRecord,
  recordToInbox,
  recordToLedger,
  recordToRejection,
  rejectionToRecord,
  recordToTransaction,
  recordToWallet,
  transactionToRecord,
  walletToRecord,
} from "./mappers";

interface SqlResult<T> {
  rows: T[];
  affected: number;
}

/** Raw SQL with a structured result (rows + affected) on the manager's connection. */
export async function sql<T = Record<string, unknown>>(
  m: EntityManager,
  query: string,
  params: unknown[] = [],
): Promise<SqlResult<T>> {
  const runner = m.queryRunner ?? m.dataSource.createQueryRunner();
  try {
    const result = await runner.query(query, params, true);
    return { rows: (result.records ?? []) as T[], affected: result.affected ?? 0 };
  } finally {
    if (!m.queryRunner) await runner.release();
  }
}

function pgCode(error: unknown): string | undefined {
  const e = error as { driverError?: { code?: string }; code?: string };
  return e?.driverError?.code ?? e?.code;
}

function pgConstraint(error: unknown): string | undefined {
  return (error as { driverError?: { constraint?: string } })?.driverError?.constraint;
}

export class TypeOrmWalletRepository implements WalletRepository {
  constructor(
    private readonly m: EntityManager,
    private readonly metrics: Metrics,
  ) {}

  async findById(id: string): Promise<Wallet | undefined> {
    const record = await this.m.getRepository(WalletSchema).findOneBy({ id });
    return record ? recordToWallet(record) : undefined;
  }

  /**
   * Row lock on the wallet (SELECT ... FOR NO KEY UPDATE). Per-wallet, never global.
   *
   * NO KEY UPDATE, not UPDATE: it still serializes every writer of the wallet
   * (it conflicts with itself), but not with the FOR KEY SHARE lock that a
   * foreign-key check takes — so registering a transaction at intake (an
   * INSERT referencing the wallet) never queues behind a hot wallet's writers.
   * The wallet's key columns never change, which is what makes this enough.
   *
   * First tries NOWAIT inside a savepoint purely to *measure* contention (the
   * `lock_conflicts_total{reason="contended"}` metric); if the row is busy it
   * rolls back to the savepoint and waits normally, bounded by lock_timeout.
   */
  async lockById(id: string): Promise<Wallet | undefined> {
    const repo = this.m.getRepository(WalletSchema);
    await this.m.query("SAVEPOINT wallet_lock");
    try {
      const record = await repo
        .createQueryBuilder("w")
        .setLock("for_no_key_update")
        .setOnLocked("nowait")
        .where("w.id = :id", { id })
        .getOne();
      await this.m.query("RELEASE SAVEPOINT wallet_lock");
      return record ? recordToWallet(record) : undefined;
    } catch (error) {
      if (pgCode(error) !== "55P03") throw error;
      await this.m.query("ROLLBACK TO SAVEPOINT wallet_lock");
      this.metrics.lockConflict("contended");
    }
    const started = performance.now();
    const record = await repo.createQueryBuilder("w").setLock("for_no_key_update").where("w.id = :id", { id }).getOne();
    this.metrics.lockWait((performance.now() - started) / 1000);
    return record ? recordToWallet(record) : undefined;
  }

  async insert(wallet: Wallet): Promise<void> {
    try {
      await this.m.getRepository(WalletSchema).insert(walletToRecord(wallet));
    } catch (error) {
      if (pgCode(error) === "23505" && pgConstraint(error) === "wallets_player_currency_uq") {
        throw new WalletAlreadyExistsError(wallet.playerId, wallet.currency);
      }
      throw error;
    }
  }

  async update(wallet: Wallet, expectedVersion: number): Promise<void> {
    // Optimistic check on top of the row lock: defense in depth against any
    // code path that would write without holding the lock.
    const result = await this.m
      .createQueryBuilder()
      .update(WalletSchema)
      .set({ balance: wallet.balance.amount, version: wallet.version, updatedAt: wallet.updatedAt } as Partial<WalletRecord>)
      .where("id = :id AND version = :expectedVersion", { id: wallet.id, expectedVersion })
      .execute();
    if (result.affected !== 1) {
      this.metrics.lockConflict("version_conflict");
      throw new ConcurrencyConflictError("version_conflict", `wallet ${wallet.id} moved past version ${expectedVersion}`);
    }
  }
}

export class TypeOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly m: EntityManager) {}

  private get repo() {
    return this.m.getRepository(WagerTransactionSchema);
  }

  async findById(id: string): Promise<WagerTransaction | undefined> {
    const r = await this.repo.findOneBy({ id });
    return r ? recordToTransaction(r) : undefined;
  }

  async lockById(id: string): Promise<WagerTransaction | undefined> {
    const r = await this.repo.createQueryBuilder("t").setLock("pessimistic_write").where("t.id = :id", { id }).getOne();
    return r ? recordToTransaction(r) : undefined;
  }

  async findByIdempotencyKey(key: string): Promise<WagerTransaction | undefined> {
    const r = await this.repo.findOneBy({ idempotencyKey: key });
    return r ? recordToTransaction(r) : undefined;
  }

  async findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    const r = await this.repo.findOneBy({ providerId, externalTransactionId });
    return r ? recordToTransaction(r) : undefined;
  }

  async findByRequestId(requestId: string): Promise<WagerTransaction[]> {
    const rows = await this.repo.find({ where: { requestId }, order: { createdAt: "ASC" }, take: 100 });
    return rows.map(recordToTransaction);
  }

  async insert(tx: WagerTransaction): Promise<void> {
    await this.repo.insert(transactionToRecord(tx));
  }

  async update(tx: WagerTransaction): Promise<void> {
    const r = transactionToRecord(tx);
    const mutable: Partial<WagerTransactionRecord> = {
      status: r.status,
      failureCode: r.failureCode,
      observedBalance: r.observedBalance,
      observedBalanceCurrency: r.observedBalanceCurrency,
      referenceTransactionId: r.referenceTransactionId,
      referenceAttempts: r.referenceAttempts,
      nextReferenceAttemptAt: r.nextReferenceAttemptAt,
      processedAt: r.processedAt,
      updatedAt: r.updatedAt,
    };
    await this.repo.update({ id: tx.id }, mutable);
  }

  async isReversed(transactionId: string): Promise<boolean> {
    const { rows } = await sql(
      this.m,
      `SELECT 1 FROM wager_transactions
        WHERE reference_transaction_id = $1 AND kind IN ('REFUND', 'ROLLBACK') AND status = 'PROCESSED'
        LIMIT 1`,
      [transactionId],
    );
    return rows.length > 0;
  }

  async wakeDependents(providerId: string, externalTransactionId: string, walletId: string, at: Date): Promise<number> {
    const { affected } = await sql(
      this.m,
      `UPDATE wager_transactions
          SET next_reference_attempt_at = $4, updated_at = $4
        WHERE status = 'PENDING_REFERENCE'
          AND provider_id = $1 AND reference_external_transaction_id = $2 AND wallet_id = $3
          AND next_reference_attempt_at > $4`,
      [providerId, externalTransactionId, walletId, at],
    );
    return affected;
  }
}

export class TypeOrmLedgerRepository implements LedgerRepository {
  constructor(private readonly m: EntityManager) {}

  async append(entry: WalletLedgerEntry): Promise<void> {
    await this.m.getRepository(LedgerEntrySchema).insert(ledgerToRecord(entry));
  }

  async page(walletId: string, afterVersion: number, limit: number): Promise<WalletLedgerEntry[]> {
    const rows = await this.m
      .getRepository(LedgerEntrySchema)
      .createQueryBuilder("e")
      .where("e.walletId = :walletId AND e.walletVersion > :afterVersion", { walletId, afterVersion })
      .orderBy("e.walletVersion", "ASC")
      .limit(limit)
      .getMany();
    return rows.map(recordToLedger);
  }
}

export class TypeOrmInboxRepository implements InboxRepository {
  constructor(private readonly m: EntityManager) {}

  async tryInsert(message: InboxMessage): Promise<boolean> {
    const r = inboxToRecord(message);
    const { rows } = await sql(
      this.m,
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (consumer_name, message_id) DO NOTHING
       RETURNING message_id`,
      [r.consumerName, r.messageId, r.payloadHash, r.receivedAt, r.processedAt],
    );
    return rows.length === 1;
  }

  async find(consumerName: string, messageId: string): Promise<InboxMessage | undefined> {
    const r = await this.m.getRepository(InboxMessageSchema).findOneBy({ consumerName, messageId });
    return r ? recordToInbox(r) : undefined;
  }
}

export class TypeOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly m: EntityManager) {}

  async enqueue(messages: OutboxMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const repo = this.m.getRepository(OutboxMessageSchema);
    // jsonb payload: TypeORM's deep-partial type does not model Record<string, unknown>.
    await repo.insert(messages.map(outboxToRecord) as unknown as Parameters<typeof repo.insert>[0]);
  }
}

export class TypeOrmUnknownWalletRejectionRepository implements UnknownWalletRejectionRepository {
  constructor(private readonly m: EntityManager) {}

  private get repo() {
    return this.m.getRepository(UnknownWalletRejectionSchema);
  }

  async findByIdempotencyKey(key: string): Promise<UnknownWalletRejection | undefined> {
    const r = await this.repo.findOneBy({ idempotencyKey: key });
    return r ? recordToRejection(r) : undefined;
  }

  async findByExternalId(providerId: string, externalTransactionId: string): Promise<UnknownWalletRejection | undefined> {
    const r = await this.repo.findOneBy({ providerId, externalTransactionId });
    return r ? recordToRejection(r) : undefined;
  }

  async insertIfAbsent(rejection: UnknownWalletRejection): Promise<boolean> {
    const result = await this.repo.createQueryBuilder().insert().values(rejectionToRecord(rejection)).orIgnore().returning(["id"]).execute();
    return (result.raw as unknown[]).length === 1;
  }
}

export function transactionScope(m: EntityManager, metrics: Metrics): TransactionScope {
  return {
    wallets: new TypeOrmWalletRepository(m, metrics),
    transactions: new TypeOrmWagerTransactionRepository(m),
    ledger: new TypeOrmLedgerRepository(m),
    inbox: new TypeOrmInboxRepository(m),
    outbox: new TypeOrmOutboxRepository(m),
    rejections: new TypeOrmUnknownWalletRejectionRepository(m),
  };
}

/** Only the lookups, bound to the manager: the object itself has no write methods to reach for. */
export function readScope(m: EntityManager, metrics: Metrics): ReadScope {
  const wallets = new TypeOrmWalletRepository(m, metrics);
  const transactions = new TypeOrmWagerTransactionRepository(m);
  const ledger = new TypeOrmLedgerRepository(m);
  return {
    wallets: { findById: (id) => wallets.findById(id) },
    transactions: {
      findById: (id) => transactions.findById(id),
      findByIdempotencyKey: (key) => transactions.findByIdempotencyKey(key),
      findByExternalId: (providerId, externalId) => transactions.findByExternalId(providerId, externalId),
      findByRequestId: (requestId) => transactions.findByRequestId(requestId),
    },
    ledger: { page: (walletId, afterVersion, limit) => ledger.page(walletId, afterVersion, limit) },
  };
}
