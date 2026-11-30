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
  /** A transaction left PENDING by an interrupted request was finished by the worker. */
  stalledTransactionRecovered(): void;
  /** Transactions registered at intake and not applied yet. */
  pendingIntake(pending: number, oldestAgeSeconds: number): void;
  reconciliation(consistent: boolean): void;
}
