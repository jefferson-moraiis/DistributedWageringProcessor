import { hostname } from "node:os";
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");
const int = (def: number) => z.coerce.number().int().nonnegative().default(def);

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: int(3000),
  INSTANCE_ID: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5432/wagering"),
  DB_POOL_SIZE: int(20),
  DB_LOCK_TIMEOUT_MS: int(5_000),
  DB_STATEMENT_TIMEOUT_MS: int(15_000),
  DB_CONNECT_RETRIES: int(30),

  AWS_REGION: z.string().default("us-east-1"),
  AWS_ENDPOINT_URL: z.string().default("http://localhost:4566"),
  AWS_ACCESS_KEY_ID: z.string().default("test"),
  AWS_SECRET_ACCESS_KEY: z.string().default("test"),
  SQS_WAGER_QUEUE: z.string().default("wager-transactions.fifo"),
  SQS_WAGER_DLQ: z.string().default("wager-transactions-dlq.fifo"),
  SQS_EVENTS_QUEUE: z.string().default("wagering-events.fifo"),
  SQS_AUTO_CREATE_QUEUES: bool.default(true),
  SQS_WAIT_TIME_SECONDS: int(10),
  SQS_VISIBILITY_TIMEOUT_SECONDS: int(30),
  SQS_BATCH_SIZE: z.coerce.number().int().min(1).max(10).default(10),
  /** Deliveries allowed before the consumer moves a message to the DLQ itself. */
  SQS_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  SQS_RETRY_BASE_SECONDS: int(1),
  SQS_RETRY_MAX_SECONDS: int(60),
  SHUTDOWN_TIMEOUT_MS: int(15_000),

  OUTBOX_POLL_INTERVAL_MS: int(250),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).default(50),
  OUTBOX_LEASE_MS: int(30_000),
  OUTBOX_RETRY_BASE_MS: int(1_000),
  OUTBOX_RETRY_MAX_MS: int(300_000),

  PENDING_REFERENCE_POLL_INTERVAL_MS: int(500),
  PENDING_REFERENCE_BATCH_SIZE: z.coerce.number().int().min(1).default(50),
  PENDING_REFERENCE_LEASE_MS: int(30_000),
  REFERENCE_RETRY_BASE_MS: int(1_000),
  REFERENCE_RETRY_MAX_MS: int(60_000),
  REFERENCE_RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(10),
  REFERENCE_RETRY_TTL_MS: int(15 * 60_000),

  /** A PENDING transaction older than this belongs to an interrupted request and is resumed. */
  STALLED_TRANSACTION_AFTER_MS: int(30_000),
  STALLED_TRANSACTION_POLL_INTERVAL_MS: int(5_000),
  STALLED_TRANSACTION_BATCH_SIZE: z.coerce.number().int().min(1).default(50),

  ENABLE_HTTP: bool.default(true),
  ENABLE_SQS_CONSUMER: bool.default(true),
  ENABLE_OUTBOX_PUBLISHER: bool.default(true),
  ENABLE_PENDING_REFERENCE_WORKER: bool.default(true),
  ENABLE_STALLED_TRANSACTION_WORKER: bool.default(true),

  /** Test-only crash points; ignored when NODE_ENV=production. */
  FAULT_INJECTION: z
    .enum(["none", "crash-after-intake", "crash-after-commit-before-ack", "crash-after-outbox-claim"])
    .default("none"),
});

export type AppConfig = ReturnType<typeof loadConfig>;

export function loadConfig(env: Record<string, string | undefined> = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid configuration: ${problems}`);
  }
  const c = parsed.data;
  return {
    ...c,
    INSTANCE_ID: c.INSTANCE_ID ?? `${hostname()}-${process.pid}`,
    FAULT_INJECTION: c.NODE_ENV === "production" ? ("none" as const) : c.FAULT_INJECTION,
  };
}
