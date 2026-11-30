import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";

export type IntakeResult =
  | "registered"
  | "already-registered"
  | "unknown-wallet";

export interface WagerIntakeStore {
  registerPending(tx: WagerTransaction): Promise<IntakeResult>;
}

export interface TransactionClaim {
  transactionId: string;
  walletId: string;
  requestId: string | undefined;
}

export interface PendingReferenceQueue {
  claimDue(limit: number, leaseMs: number): Promise<TransactionClaim[]>;
}

export interface StalledTransactionQueue {
  claimStalled(limit: number, stalledAfterMs: number): Promise<TransactionClaim[]>;
  pendingIntake(): Promise<{ pending: number; oldestAgeSeconds: number }>;
}

export interface OutboxStore {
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
  read(walletId: string): Promise<ReconciliationRow | undefined>;
}
