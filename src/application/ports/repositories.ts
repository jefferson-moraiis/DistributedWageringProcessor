import { WalletLedgerEntry } from "../../domain/ledger/wallet-ledger-entry";
import { InboxMessage } from "../../domain/messaging/inbox-message";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { UnknownWalletRejection } from "../../domain/wagering/unknown-wallet-rejection";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";

// Repositories are always bound to one SQL transaction (see UnitOfWork).

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  /** SELECT ... FOR NO KEY UPDATE: serializes every writer of this wallet until commit. */
  lockById(id: string): Promise<Wallet | undefined>;
  /** Fails with WalletAlreadyExistsError when (playerId, currency) exists. */
  insert(wallet: Wallet): Promise<void>;
  /** Conditional on the version read under lock; throws ConcurrencyConflictError if it moved. */
  update(wallet: Wallet, expectedVersion: number): Promise<void>;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<WagerTransaction | undefined>;
  lockById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(key: string): Promise<WagerTransaction | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  findByRequestId(requestId: string): Promise<WagerTransaction[]>;
  insert(tx: WagerTransaction): Promise<void>;
  /** Persists the mutable part (status, failure, schedule) of a non-terminal row. */
  update(tx: WagerTransaction): Promise<void>;
  /** True when a PROCESSED REFUND/ROLLBACK already reverses `transactionId`. */
  isReversed(transactionId: string): Promise<boolean>;
  /** Makes PENDING_REFERENCE transactions waiting for this one due now. Returns how many. */
  wakeDependents(providerId: string, externalTransactionId: string, walletId: string, at: Date): Promise<number>;
}

export interface UnknownWalletRejectionRepository {
  findByIdempotencyKey(key: string): Promise<UnknownWalletRejection | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<UnknownWalletRejection | undefined>;
  /**
   * INSERT ... ON CONFLICT DO NOTHING. False: another request already holds
   * the key or the provider transaction (a concurrent insert is waited for).
   */
  insertIfAbsent(rejection: UnknownWalletRejection): Promise<boolean>;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
  /** Entries with walletVersion > afterVersion, ascending. */
  page(walletId: string, afterVersion: number, limit: number): Promise<WalletLedgerEntry[]>;
}

export interface InboxRepository {
  /** INSERT ... ON CONFLICT DO NOTHING. False means the message was already consumed. */
  tryInsert(message: InboxMessage): Promise<boolean>;
  find(consumerName: string, messageId: string): Promise<InboxMessage | undefined>;
}

export interface OutboxRepository {
  enqueue(messages: OutboxMessage[]): Promise<void>;
}
