import {
  InboxRepository,
  LedgerRepository,
  OutboxRepository,
  WagerTransactionRepository,
  WalletRepository,
} from "./repositories";

export interface TransactionScope {
  wallets: WalletRepository;
  transactions: WagerTransactionRepository;
  ledger: LedgerRepository;
  inbox: InboxRepository;
  outbox: OutboxRepository;
}

/**
 * Runs `work` inside one SQL transaction (READ COMMITTED + explicit row
 * locks). Everything written through the scope commits or rolls back
 * together; infrastructure errors come out translated to ApplicationErrors.
 */
export interface UnitOfWork {
  run<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T>;
  /** Plain reads, no explicit transaction. */
  read<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T>;
}
