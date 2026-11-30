import {
  InboxRepository,
  LedgerRepository,
  OutboxRepository,
  UnknownWalletRejectionRepository,
  WagerTransactionRepository,
  WalletRepository,
} from "./repositories";

export interface TransactionScope {
  wallets: WalletRepository;
  transactions: WagerTransactionRepository;
  ledger: LedgerRepository;
  inbox: InboxRepository;
  outbox: OutboxRepository;
  rejections: UnknownWalletRejectionRepository;
}

/**
 * What a plain read (outside any SQL transaction) may do: look things up.
 * No inserts, updates, appends, enqueues or row locks — those only exist in
 * a TransactionScope, so a write can never happen outside a transaction.
 */
export interface ReadScope {
  wallets: Pick<WalletRepository, "findById">;
  transactions: Pick<WagerTransactionRepository, "findById" | "findByIdempotencyKey" | "findByExternalId" | "findByRequestId">;
  ledger: Pick<LedgerRepository, "page">;
}

/**
 * Runs `work` inside one SQL transaction (READ COMMITTED + explicit row
 * locks). Everything written through the scope commits or rolls back
 * together; infrastructure errors come out translated to ApplicationErrors.
 */
export interface UnitOfWork {
  run<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T>;
  /** Plain reads, no explicit transaction. */
  read<T>(work: (scope: ReadScope) => Promise<T>): Promise<T>;
}
