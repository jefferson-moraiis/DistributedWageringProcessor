import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";

export type IntakeResult =
  /** This request created the PENDING row. */
  | "registered"
  /** The idempotency key (or provider id) is already taken: replay, conflict or resume. */
  | "already-registered"
  /** No wallet to attach a row to (FK); the submit path records the rejection as an event. */
  | "unknown-wallet";

export interface WagerIntakeStore {
  /**
   * Stores a PENDING transaction, durably and on its own (not inside the
   * caller's transaction), unless the key / provider id is already taken or
   * the wallet does not exist. Never blocks on the wallet's writers.
   */
  registerPending(tx: WagerTransaction): Promise<IntakeResult>;
}

/** A transaction handed to a background worker, with the request it belongs to. */
export interface TransactionClaim {
  transactionId: string;
  walletId: string;
  /** End-to-end id of the request that created the transaction (undefined for legacy rows). */
  requestId: string | undefined;
}

export interface PendingReferenceQueue {
  /** Leases due PENDING_REFERENCE transactions (FOR UPDATE SKIP LOCKED) so instances never share one. */
  claimDue(limit: number, leaseMs: number): Promise<TransactionClaim[]>;
}

export interface StalledTransactionQueue {
  /**
   * Leases transactions left PENDING for longer than `stalledAfterMs` (the
   * request that registered them was interrupted). The claim touches the row,
   * so it is not handed out again before another `stalledAfterMs`.
   */
  claimStalled(limit: number, stalledAfterMs: number): Promise<TransactionClaim[]>;
  /** How many transactions are PENDING right now and how old the oldest is. */
  pendingIntake(): Promise<{ pending: number; oldestAgeSeconds: number }>;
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
