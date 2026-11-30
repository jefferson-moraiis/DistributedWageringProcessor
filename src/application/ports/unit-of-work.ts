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

export interface ReadScope {
  wallets: Pick<WalletRepository, "findById">;
  transactions: Pick<WagerTransactionRepository, "findById" | "findByIdempotencyKey" | "findByExternalId" | "findByRequestId">;
  ledger: Pick<LedgerRepository, "page">;
}

export interface UnitOfWork {
  run<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T>;
  read<T>(work: (scope: ReadScope) => Promise<T>): Promise<T>;
}
