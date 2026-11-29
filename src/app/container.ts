import { SQSClient } from "@aws-sdk/client-sqs";
import { DataSource } from "typeorm";
import { Clock, IdGenerator, Logger, Metrics, UnitOfWork } from "../application/ports";
import { WageringQueries } from "../application/queries";
import { WagerDecisionRecorder } from "../application/wagering/decision-recorder";
import { RecordWagerFailureUseCase } from "../application/wagering/record-wager-failure";
import { ResolvePendingReferenceUseCase } from "../application/wagering/resolve-pending-reference";
import { SubmitWagerTransactionUseCase } from "../application/wagering/submit-wager-transaction";
import { CreateWalletUseCase } from "../application/wallets/create-wallet";
import { ReconcileWalletUseCase } from "../application/wallets/reconcile-wallet";
import type { AppConfig } from "../config";
import { ReferenceRetryPolicy, ReferenceRetryPolicyConfig } from "../domain/wagering/reference-retry-policy";
import { createSqsClient, QueueUrls, resolveQueues } from "../infrastructure/messaging/sqs";
import { SqsEventPublisher } from "../infrastructure/messaging/sqs-event-publisher";
import { PromMetrics } from "../infrastructure/observability/prom-metrics";
import { PgOutboxStore, PgPendingReferenceQueue, PgReconciliationReader } from "../infrastructure/persistence/background-stores";
import { createDataSource } from "../infrastructure/persistence/data-source";
import { TypeOrmUnitOfWork } from "../infrastructure/persistence/typeorm-unit-of-work";
import { SystemClock, UuidV7Generator } from "../infrastructure/system";
import { OutboxPublisherWorker } from "../infrastructure/workers/outbox-publisher";
import { PendingReferenceWorker } from "../infrastructure/workers/pending-reference-worker";
import { SqsWagerConsumer } from "../interface/sqs/wager-consumer";

export interface ApplicationDeps {
  dataSource: DataSource;
  metrics: Metrics;
  logger: Logger;
  clock?: Clock;
  ids?: IdGenerator;
  referenceRetry?: ReferenceRetryPolicyConfig;
}

/** Use cases wired to TypeORM. No HTTP, no SQS: reusable from tests and scripts. */
export function buildApplication(deps: ApplicationDeps) {
  const clock = deps.clock ?? new SystemClock();
  const ids = deps.ids ?? new UuidV7Generator();
  const uow: UnitOfWork = new TypeOrmUnitOfWork(deps.dataSource, deps.metrics);
  const retryPolicy = new ReferenceRetryPolicy(deps.referenceRetry ?? ReferenceRetryPolicy.defaults);
  const recorder = new WagerDecisionRecorder(ids);
  const common = { uow, clock, ids, metrics: deps.metrics, logger: deps.logger };

  return {
    clock,
    ids,
    uow,
    submitWager: new SubmitWagerTransactionUseCase({ ...common, retryPolicy, recorder }),
    resolvePendingReference: new ResolvePendingReferenceUseCase({ ...common, retryPolicy, recorder }),
    recordWagerFailure: new RecordWagerFailureUseCase(common),
    createWallet: new CreateWalletUseCase(common),
    reconcileWallet: new ReconcileWalletUseCase(new PgReconciliationReader(deps.dataSource), deps.metrics, deps.logger),
    queries: new WageringQueries(uow),
    pendingReferenceQueue: new PgPendingReferenceQueue(deps.dataSource),
    outboxStore: new PgOutboxStore(deps.dataSource),
  };
}

export type Application = ReturnType<typeof buildApplication>;

export interface Container {
  config: AppConfig;
  logger: Logger;
  metrics: PromMetrics;
  dataSource: DataSource;
  sqs: SQSClient;
  queues: QueueUrls;
  app: Application;
  consumer?: SqsWagerConsumer;
  outboxWorker?: OutboxPublisherWorker;
  pendingReferenceWorker?: PendingReferenceWorker;
}

async function withStartupRetry<T>(what: string, attempts: number, logger: Logger, fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i >= attempts) throw error;
      logger.warn(`${what} not ready, retrying`, { attempt: i, error: error instanceof Error ? error.message : String(error) });
      await Bun.sleep(Math.min(250 * 2 ** i, 5_000));
    }
  }
}

export async function buildContainer(config: AppConfig, logger: Logger): Promise<Container> {
  const metrics = new PromMetrics({ instance: config.INSTANCE_ID });
  const dataSource = createDataSource({
    url: config.DATABASE_URL,
    poolSize: config.DB_POOL_SIZE,
    lockTimeoutMs: config.DB_LOCK_TIMEOUT_MS,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    applicationName: `wagering-${config.INSTANCE_ID}`,
  });
  await withStartupRetry("postgres", config.DB_CONNECT_RETRIES, logger, () => dataSource.initialize());

  const sqs = createSqsClient(config);
  const queues = await withStartupRetry("sqs", config.DB_CONNECT_RETRIES, logger, () => resolveQueues(sqs, config));

  const app = buildApplication({
    dataSource,
    metrics,
    logger,
    referenceRetry: {
      baseDelayMs: config.REFERENCE_RETRY_BASE_MS,
      maxDelayMs: config.REFERENCE_RETRY_MAX_MS,
      maxAttempts: config.REFERENCE_RETRY_MAX_ATTEMPTS,
      ttlMs: config.REFERENCE_RETRY_TTL_MS,
    },
  });

  const container: Container = { config, logger, metrics, dataSource, sqs, queues, app };

  if (config.ENABLE_SQS_CONSUMER) {
    container.consumer = new SqsWagerConsumer(sqs, app.submitWager, app.recordWagerFailure, metrics, logger, {
      queueUrl: queues.wager,
      dlqUrl: queues.dlq,
      consumerName: "wager-transactions-consumer",
      waitTimeSeconds: config.SQS_WAIT_TIME_SECONDS,
      visibilityTimeoutSeconds: config.SQS_VISIBILITY_TIMEOUT_SECONDS,
      batchSize: config.SQS_BATCH_SIZE,
      maxAttempts: config.SQS_MAX_ATTEMPTS,
      retryBaseSeconds: config.SQS_RETRY_BASE_SECONDS,
      retryMaxSeconds: config.SQS_RETRY_MAX_SECONDS,
      shutdownTimeoutMs: config.SHUTDOWN_TIMEOUT_MS,
      crashAfterCommitBeforeAck: config.FAULT_INJECTION === "crash-after-commit-before-ack",
    });
  }
  if (config.ENABLE_OUTBOX_PUBLISHER) {
    container.outboxWorker = new OutboxPublisherWorker(
      app.outboxStore,
      new SqsEventPublisher(sqs, queues.events),
      app.clock,
      metrics,
      logger,
      {
        instanceId: config.INSTANCE_ID,
        batchSize: config.OUTBOX_BATCH_SIZE,
        leaseMs: config.OUTBOX_LEASE_MS,
        pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
        backoff: { baseDelayMs: config.OUTBOX_RETRY_BASE_MS, maxDelayMs: config.OUTBOX_RETRY_MAX_MS },
        crashAfterClaim: config.FAULT_INJECTION === "crash-after-outbox-claim",
      },
    );
  }
  if (config.ENABLE_PENDING_REFERENCE_WORKER) {
    container.pendingReferenceWorker = new PendingReferenceWorker(app.pendingReferenceQueue, app.resolvePendingReference, logger, {
      batchSize: config.PENDING_REFERENCE_BATCH_SIZE,
      leaseMs: config.PENDING_REFERENCE_LEASE_MS,
      pollIntervalMs: config.PENDING_REFERENCE_POLL_INTERVAL_MS,
    });
  }
  return container;
}

export { createSqsClient };
