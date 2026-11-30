import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import { AuthMetrics, AuthRejection, KeySetRefresh, Metrics, Source } from "../../application/ports";

/** Prometheus implementation of the Metrics port, exposed at GET /metrics. */
export class PromMetrics implements Metrics, AuthMetrics {
  readonly registry = new Registry();

  private readonly transactions: Counter;
  private readonly duplicates: Counter;
  private readonly idempotencyConflicts: Counter;
  private readonly retries: Counter;
  private readonly lockConflicts: Counter;
  private readonly lockWaitSeconds: Histogram;
  private readonly processingSeconds: Histogram;
  private readonly deadLettered: Counter;
  private readonly consumed: Counter;
  private readonly outboxPublishedTotal: Counter;
  private readonly outboxFailures: Counter;
  private readonly outboxPublishLag: Histogram;
  private readonly outboxPending: Gauge;
  private readonly outboxOldestAge: Gauge;
  private readonly pendingReferences: Counter;
  private readonly stalledRecovered: Counter;
  private readonly intakePending: Gauge;
  private readonly intakeOldestAge: Gauge;
  private readonly reconciliations: Counter;
  private readonly authRejections: Counter;
  private readonly keySetRefreshes: Counter;

  constructor(defaultLabels: Record<string, string> = {}, collectDefaults = true) {
    this.registry.setDefaultLabels(defaultLabels);
    if (collectDefaults) collectDefaultMetrics({ register: this.registry });
    const registers = [this.registry];

    this.transactions = new Counter({
      name: "wagering_transactions_total",
      help: "Wager transactions decided, by status",
      labelNames: ["source", "kind", "status", "failure_code"],
      registers,
    });
    this.duplicates = new Counter({
      name: "wagering_duplicates_total",
      help: "Duplicates detected (inbox = same message, idempotency_key = same request)",
      labelNames: ["source", "layer"],
      registers,
    });
    this.idempotencyConflicts = new Counter({
      name: "wagering_idempotency_conflicts_total",
      help: "Same idempotency key or external id with a different payload",
      labelNames: ["source"],
      registers,
    });
    this.retries = new Counter({
      name: "wagering_retries_total",
      help: "In-process retries after a lost race",
      labelNames: ["operation", "reason"],
      registers,
    });
    this.lockConflicts = new Counter({
      name: "wagering_lock_conflicts_total",
      help: "Lock contention and concurrency conflicts by reason",
      labelNames: ["reason"],
      registers,
    });
    this.lockWaitSeconds = new Histogram({
      name: "wagering_wallet_lock_wait_seconds",
      help: "Time spent waiting for a contended wallet row lock",
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers,
    });
    this.processingSeconds = new Histogram({
      name: "wagering_processing_duration_seconds",
      help: "End-to-end processing latency of a wager transaction",
      labelNames: ["source"],
      buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers,
    });
    this.deadLettered = new Counter({
      name: "wagering_sqs_dead_lettered_total",
      help: "Messages moved to the DLQ",
      labelNames: ["reason"],
      registers,
    });
    this.consumed = new Counter({
      name: "wagering_sqs_messages_total",
      help: "Consumed messages by outcome",
      labelNames: ["outcome"],
      registers,
    });
    this.outboxPublishedTotal = new Counter({
      name: "wagering_outbox_published_total",
      help: "Outbox events published",
      registers,
    });
    this.outboxFailures = new Counter({
      name: "wagering_outbox_publish_failures_total",
      help: "Outbox publish attempts that failed and were rescheduled",
      registers,
    });
    this.outboxPublishLag = new Histogram({
      name: "wagering_outbox_publish_lag_seconds",
      help: "Delay between commit (occurredAt) and publication",
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300],
      registers,
    });
    this.outboxPending = new Gauge({
      name: "wagering_outbox_pending",
      help: "Unpublished outbox events",
      registers,
    });
    this.outboxOldestAge = new Gauge({
      name: "wagering_outbox_lag_seconds",
      help: "Age of the oldest unpublished outbox event (outbox lag)",
      registers,
    });
    this.pendingReferences = new Counter({
      name: "wagering_pending_reference_total",
      help: "PENDING_REFERENCE lifecycle",
      labelNames: ["outcome"],
      registers,
    });
    this.stalledRecovered = new Counter({
      name: "wagering_stalled_transactions_recovered_total",
      help: "Transactions left PENDING by an interrupted request and finished by the worker",
      registers,
    });
    this.intakePending = new Gauge({
      name: "wagering_transactions_pending",
      help: "Transactions registered at intake (PENDING) and not applied yet",
      registers,
    });
    this.intakeOldestAge = new Gauge({
      name: "wagering_transactions_pending_oldest_age_seconds",
      help: "Age of the oldest PENDING transaction (a growing value means requests are stalling)",
      registers,
    });
    this.reconciliations = new Counter({
      name: "wagering_reconciliations_total",
      help: "Wallet reconciliations by result",
      labelNames: ["result"],
      registers,
    });
    this.authRejections = new Counter({
      name: "wagering_auth_rejections_total",
      help: "HTTP requests refused by authentication or authorization, by reason",
      labelNames: ["reason"],
      registers,
    });
    this.keySetRefreshes = new Counter({
      name: "wagering_auth_keyset_refreshes_total",
      help: "Signing key set refreshes from the identity provider, by outcome",
      labelNames: ["outcome"],
      registers,
    });
  }

  transactionDecided(l: { source: Source; kind: string; status: string; failureCode?: string | undefined }): void {
    this.transactions.inc({ source: l.source, kind: l.kind, status: l.status, failure_code: l.failureCode ?? "" });
  }
  duplicateDetected(l: { source: Source; layer: "inbox" | "idempotency_key" }): void {
    this.duplicates.inc(l);
  }
  idempotencyConflict(source: Source): void {
    this.idempotencyConflicts.inc({ source });
  }
  retry(l: { operation: string; reason: string }): void {
    this.retries.inc(l);
  }
  lockConflict(reason: string): void {
    this.lockConflicts.inc({ reason });
  }
  lockWait(seconds: number): void {
    this.lockWaitSeconds.observe(seconds);
  }
  processingDuration(source: Source, seconds: number): void {
    this.processingSeconds.observe({ source }, seconds);
  }
  messageDeadLettered(reason: string): void {
    this.deadLettered.inc({ reason });
  }
  messageConsumed(outcome: string): void {
    this.consumed.inc({ outcome });
  }
  outboxPublished(count: number, lagSeconds: number[]): void {
    this.outboxPublishedTotal.inc(count);
    for (const lag of lagSeconds) this.outboxPublishLag.observe(lag);
  }
  outboxPublishFailed(count: number): void {
    this.outboxFailures.inc(count);
  }
  outboxBacklog(pending: number, oldestAgeSeconds: number): void {
    this.outboxPending.set(pending);
    this.outboxOldestAge.set(oldestAgeSeconds);
  }
  pendingReference(outcome: string): void {
    this.pendingReferences.inc({ outcome });
  }
  stalledTransactionRecovered(): void {
    this.stalledRecovered.inc();
  }
  pendingIntake(pending: number, oldestAgeSeconds: number): void {
    this.intakePending.set(pending);
    this.intakeOldestAge.set(oldestAgeSeconds);
  }
  reconciliation(consistent: boolean): void {
    this.reconciliations.inc({ result: consistent ? "consistent" : "divergent" });
  }

  authRejected(reason: AuthRejection): void {
    this.authRejections.inc({ reason });
  }

  keySetRefreshed(outcome: KeySetRefresh): void {
    this.keySetRefreshes.inc({ outcome });
  }
}
