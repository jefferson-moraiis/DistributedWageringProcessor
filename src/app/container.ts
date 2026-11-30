import { SQSClient } from "@aws-sdk/client-sqs";
import { DataSource } from "typeorm";
import { ReadinessCheck } from "../application/health/readiness";
import { AccessTokenVerifier, Clock, IdGenerator, Logger, Metrics, OutboxStore, UnitOfWork } from "../application/ports";
import { WageringQueries } from "../application/queries";
import { WagerDecisionRecorder } from "../application/wagering/decision-recorder";
import { WagerDecider } from "../application/wagering/wager-decider";
import { RecordWagerFailureUseCase } from "../application/wagering/record-wager-failure";
import { RecoverStalledTransactionUseCase } from "../application/wagering/recover-stalled-transaction";
import { ResolvePendingReferenceUseCase } from "../application/wagering/resolve-pending-reference";
import { AuthorizingSubmitWagerTransaction, AuthorizingTransactionQueries } from "../application/wagering/authorized-wagering";
import { SubmitWagerTransaction, SubmitWagerTransactionUseCase } from "../application/wagering/submit-wager-transaction";
import { PersistentWagerIntake, WagerIntake } from "../application/wagering/wager-intake";
import { AuthorizingCreateWallet, AuthorizingReconcileWallet, AuthorizingWalletQueries } from "../application/wallets/authorized-wallets";
import { CreateWalletUseCase } from "../application/wallets/create-wallet";
import { ReconcileWalletUseCase } from "../application/wallets/reconcile-wallet";
import type { AppConfig } from "../config";
import { ReferenceRetryPolicy, ReferenceRetryPolicyConfig } from "../domain/wagering/reference-retry-policy";
import { JwtAccessTokenVerifier } from "../infrastructure/auth/jwt-access-token-verifier";
import { RemoteKeySet } from "../infrastructure/auth/remote-key-set";
import { CrashAfterCommit, CrashAfterIntake, CrashAfterOutboxClaim, FaultInjection } from "../infrastructure/fault-injection";
import { PostgresHealthIndicator, SqsHealthIndicator } from "../infrastructure/health/indicators";
import { createSqsClient, QueueUrls, resolveQueues } from "../infrastructure/messaging/sqs";
import { SqsEventPublisher } from "../infrastructure/messaging/sqs-event-publisher";
import { PromMetrics } from "../infrastructure/observability/prom-metrics";
import {
  PgOutboxStore,
  PgPendingReferenceQueue,
  PgReconciliationReader,
  PgStalledTransactionQueue,
  PgWagerIntakeStore,
} from "../infrastructure/persistence/stores";
import { createDataSource } from "../infrastructure/persistence/data-source";
import { TypeOrmUnitOfWork } from "../infrastructure/persistence/typeorm-unit-of-work";
import { SystemClock, UuidV7Generator } from "../infrastructure/system";
import { BackgroundService } from "../infrastructure/workers/background-service";
import { OutboxPublisherWorker } from "../infrastructure/workers/outbox-publisher";
import { createPendingReferenceWorker } from "../infrastructure/workers/pending-reference-worker";
import { createStalledTransactionWorker } from "../infrastructure/workers/stalled-transaction-worker";
import { SqsWagerConsumer } from "../interface/sqs/wager-consumer";
import { ServiceLifecycle } from "./service-lifecycle";

export interface ApplicationDeps {
  dataSource: DataSource;
  metrics: Metrics;
  logger: Logger;
  clock?: Clock;
  ids?: IdGenerator;
  referenceRetry?: ReferenceRetryPolicyConfig;
  /** Test-only crash point inside the use cases (the others wrap transport-level ports). */
  faultInjection?: FaultInjection;
}

/** Use cases wired to TypeORM. No HTTP, no SQS: reusable from tests and scripts. */
export function buildApplication(deps: ApplicationDeps) {
  const clock = deps.clock ?? new SystemClock();
  const ids = deps.ids ?? new UuidV7Generator();
  const uow: UnitOfWork = new TypeOrmUnitOfWork(deps.dataSource, deps.metrics);
  const retryPolicy = new ReferenceRetryPolicy(deps.referenceRetry ?? ReferenceRetryPolicy.defaults);
  const decider = new WagerDecider(ids, new WagerDecisionRecorder(ids));
  const common = { uow, clock, ids, metrics: deps.metrics, logger: deps.logger };

  let intake: WagerIntake = new PersistentWagerIntake({ store: new PgWagerIntakeStore(deps.dataSource), clock, ids });
  if (deps.faultInjection === "crash-after-intake") intake = new CrashAfterIntake(intake, deps.logger);

  const submitWager = new SubmitWagerTransactionUseCase({ ...common, intake, retryPolicy, decider });

  return {
    clock,
    ids,
    uow,
    intake,
    submitWager,
    decider,
    resolvePendingReference: new ResolvePendingReferenceUseCase({ ...common, retryPolicy, decider }),
    recoverStalledTransaction: new RecoverStalledTransactionUseCase(uow, submitWager, deps.metrics, deps.logger),
    recordWagerFailure: new RecordWagerFailureUseCase(common),
    createWallet: new CreateWalletUseCase(common),
    reconcileWallet: new ReconcileWalletUseCase(new PgReconciliationReader(deps.dataSource), deps.metrics, deps.logger),
    queries: new WageringQueries(uow),
    pendingReferenceQueue: new PgPendingReferenceQueue(deps.dataSource),
    stalledTransactionQueue: new PgStalledTransactionQueue(deps.dataSource),
    outboxStore: new PgOutboxStore(deps.dataSource),
  };
}

export type Application = ReturnType<typeof buildApplication>;

export function buildHttpOperations(app: Application) {
  return {
    createWallet: new AuthorizingCreateWallet(app.createWallet),
    reconcileWallet: new AuthorizingReconcileWallet(app.reconcileWallet),
    walletQueries: new AuthorizingWalletQueries(app.queries),
    submitWager: new AuthorizingSubmitWagerTransaction(app.submitWager),
    transactionQueries: new AuthorizingTransactionQueries(app.queries),
  };
}

export type HttpOperations = ReturnType<typeof buildHttpOperations>;

export function buildAccessTokenVerifier(config: AppConfig, metrics: PromMetrics, logger: Logger): AccessTokenVerifier {
  const keys = new RemoteKeySet(
    {
      url: new URL(config.AUTH_JWKS_URI),
      timeoutMs: config.AUTH_JWKS_TIMEOUT_MS,
      maxAgeMs: config.AUTH_JWKS_MAX_AGE_MS,
      cooldownMs: config.AUTH_JWKS_COOLDOWN_MS,
      maxStaleMs: config.AUTH_JWKS_MAX_STALE_MS,
    },
    metrics,
    logger,
  );
  return new JwtAccessTokenVerifier(keys, {
    issuer: config.AUTH_ISSUER,
    audience: config.AUTH_AUDIENCE,
    algorithms: config.AUTH_ALGORITHMS,
    clockToleranceSeconds: config.AUTH_CLOCK_TOLERANCE_SECONDS,
    providerClaim: config.AUTH_PROVIDER_CLAIM,
  });
}

export interface Container {
  config: AppConfig;
  logger: Logger;
  metrics: PromMetrics;
  dataSource: DataSource;
  sqs: SQSClient;
  queues: QueueUrls;
  app: Application;
  http: HttpOperations;
  accessTokenVerifier: AccessTokenVerifier;
  readiness: ReadinessCheck;
  lifecycle: ServiceLifecycle;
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
    faultInjection: config.FAULT_INJECTION,
    referenceRetry: {
      baseDelayMs: config.REFERENCE_RETRY_BASE_MS,
      maxDelayMs: config.REFERENCE_RETRY_MAX_MS,
      maxAttempts: config.REFERENCE_RETRY_MAX_ATTEMPTS,
      ttlMs: config.REFERENCE_RETRY_TTL_MS,
    },
  });

  const intakeStage = buildIntakeServices(config, app, sqs, queues, metrics, logger);
  const relayStage = buildRelayServices(config, app, sqs, queues, metrics, logger);
  const lifecycle = new ServiceLifecycle(
    [intakeStage, relayStage],
    [
      async () => {
        if (dataSource.isInitialized) await dataSource.destroy();
      },
      () => sqs.destroy(),
    ],
    logger,
  );

  const readiness = new ReadinessCheck([new PostgresHealthIndicator(dataSource), new SqsHealthIndicator(sqs, queues.wager)], logger);
  return {
    config,
    logger,
    metrics,
    dataSource,
    sqs,
    queues,
    app,
    http: buildHttpOperations(app),
    accessTokenVerifier: buildAccessTokenVerifier(config, metrics, logger),
    readiness,
    lifecycle,
  };
}

/** Services that take in or resume work; stopped first on shutdown. */
function buildIntakeServices(
  config: AppConfig,
  app: Application,
  sqs: SQSClient,
  queues: QueueUrls,
  metrics: PromMetrics,
  logger: Logger,
): BackgroundService[] {
  const services: BackgroundService[] = [];
  if (config.ENABLE_SQS_CONSUMER) {
    const submit: SubmitWagerTransaction =
      config.FAULT_INJECTION === "crash-after-commit-before-ack" ? new CrashAfterCommit(app.submitWager, logger) : app.submitWager;
    services.push(
      new SqsWagerConsumer(sqs, submit, app.recordWagerFailure, metrics, logger, {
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
      }),
    );
  }
  if (config.ENABLE_PENDING_REFERENCE_WORKER) {
    services.push(
      createPendingReferenceWorker(app.pendingReferenceQueue, app.resolvePendingReference, logger, {
        batchSize: config.PENDING_REFERENCE_BATCH_SIZE,
        leaseMs: config.PENDING_REFERENCE_LEASE_MS,
        pollIntervalMs: config.PENDING_REFERENCE_POLL_INTERVAL_MS,
      }),
    );
  }
  if (config.ENABLE_STALLED_TRANSACTION_WORKER) {
    services.push(
      createStalledTransactionWorker(app.stalledTransactionQueue, app.recoverStalledTransaction, metrics, logger, {
        batchSize: config.STALLED_TRANSACTION_BATCH_SIZE,
        stalledAfterMs: config.STALLED_TRANSACTION_AFTER_MS,
        pollIntervalMs: config.STALLED_TRANSACTION_POLL_INTERVAL_MS,
      }),
    );
  }
  return services;
}

/** The outbox relay; stopped last so it can flush what the intake stage committed. */
function buildRelayServices(
  config: AppConfig,
  app: Application,
  sqs: SQSClient,
  queues: QueueUrls,
  metrics: PromMetrics,
  logger: Logger,
): BackgroundService[] {
  if (!config.ENABLE_OUTBOX_PUBLISHER) return [];
  const store: OutboxStore =
    config.FAULT_INJECTION === "crash-after-outbox-claim" ? new CrashAfterOutboxClaim(app.outboxStore, logger) : app.outboxStore;
  return [
    new OutboxPublisherWorker(store, new SqsEventPublisher(sqs, queues.events), app.clock, metrics, logger, {
      instanceId: config.INSTANCE_ID,
      batchSize: config.OUTBOX_BATCH_SIZE,
      leaseMs: config.OUTBOX_LEASE_MS,
      pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
      backoff: { baseDelayMs: config.OUTBOX_RETRY_BASE_MS, maxDelayMs: config.OUTBOX_RETRY_MAX_MS },
    }),
  ];
}

export { createSqsClient };
