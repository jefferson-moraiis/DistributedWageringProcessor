import { WalletLedgerEntry } from "../domain/ledger/wallet-ledger-entry";
import { InboxMessage } from "../domain/messaging/inbox-message";
import { OutboxMessage } from "../domain/messaging/outbox-message";
import { WagerTransaction } from "../domain/wagering/wager-transaction";
import { Wallet } from "../domain/wallet/wallet";

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** Time-ordered UUID (v7). */
  next(): string;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

// ---- repositories (always bound to one SQL transaction) --------------------

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  /** SELECT ... FOR UPDATE: serializes every writer of this wallet until commit. */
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
  insert(tx: WagerTransaction): Promise<void>;
  /** Persists the mutable part (status, failure, schedule) of a non-terminal row. */
  update(tx: WagerTransaction): Promise<void>;
  /** True when a PROCESSED REFUND/ROLLBACK already reverses `transactionId`. */
  isReversed(transactionId: string): Promise<boolean>;
  /** Makes PENDING_REFERENCE transactions waiting for this one due now. Returns how many. */
  wakeDependents(providerId: string, externalTransactionId: string, walletId: string, at: Date): Promise<number>;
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

// ---- background work ---------------------------------------------------------

export interface PendingReferenceClaim {
  transactionId: string;
  walletId: string;
}

export interface PendingReferenceQueue {
  /** Leases due PENDING_REFERENCE transactions (FOR UPDATE SKIP LOCKED) so instances never share one. */
  claimDue(limit: number, leaseMs: number): Promise<PendingReferenceClaim[]>;
}

export interface ClaimedOutboxMessage {
  message: OutboxMessage;
}

export interface OutboxStore {
  /** Leases due unpublished messages to `owner` (FOR UPDATE SKIP LOCKED). */
  claimDue(owner: string, limit: number, leaseMs: number): Promise<OutboxMessage[]>;
  markPublished(ids: string[], at: Date): Promise<void>;
  reschedule(message: OutboxMessage, error: string): Promise<void>;
  backlog(): Promise<{ pending: number; oldestAgeSeconds: number }>;
}

export interface PublishResult {
  published: string[];
  failed: { id: string; error: string }[];
}

export interface EventPublisher {
  publish(messages: OutboxMessage[]): Promise<PublishResult>;
}

export interface ReconciliationRow {
  walletId: string;
  currency: string;
  storedBalance: string;
  walletVersion: number;
  calculatedBalance: string;
  entries: number;
  chainBreaks: number;
  versionGaps: number;
  lastBalanceAfter: string | null;
  lastVersion: number | null;
}

export interface ReconciliationReader {
  /** One statement, one snapshot: wallet row and ledger aggregates are mutually consistent. */
  read(walletId: string): Promise<ReconciliationRow | undefined>;
}

// ---- metrics ------------------------------------------------------------------

export type Source = "http" | "sqs" | "worker" | "internal";

export interface Metrics {
  transactionDecided(labels: { source: Source; kind: string; status: string; failureCode?: string | undefined }): void;
  duplicateDetected(labels: { source: Source; layer: "inbox" | "idempotency_key" }): void;
  idempotencyConflict(source: Source): void;
  retry(labels: { operation: string; reason: string }): void;
  lockConflict(reason: "contended" | "lock_timeout" | "deadlock" | "serialization" | "unique_race" | "version_conflict"): void;
  lockWait(seconds: number): void;
  processingDuration(source: Source, seconds: number): void;
  messageDeadLettered(reason: string): void;
  messageConsumed(outcome: "acked" | "retry_scheduled" | "dead_lettered" | "returned"): void;
  outboxPublished(count: number, lagSeconds: number[]): void;
  outboxPublishFailed(count: number): void;
  outboxBacklog(pending: number, oldestAgeSeconds: number): void;
  pendingReference(outcome: "parked" | "resolved" | "rejected" | "rescheduled"): void;
  reconciliation(consistent: boolean): void;
}
