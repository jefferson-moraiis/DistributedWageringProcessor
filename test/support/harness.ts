import { DataSource } from "typeorm";
import { Application, buildApplication } from "../../src/app/container";
import { UnitOfWork } from "../../src/application/ports";
import { ExecutionContext, WagerCommand } from "../../src/application/wagering/wager-command";
import { Money } from "../../src/domain/money/money";
import { ReferenceRetryPolicyConfig } from "../../src/domain/wagering/reference-retry-policy";
import { ExternalWagerKind } from "../../src/domain/wagering/wager-transaction";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { PromMetrics } from "../../src/infrastructure/observability/prom-metrics";
import { startDataSource } from "./db";

export interface Harness {
  ds: DataSource;
  app: Application;
  metrics: PromMetrics;
  logs: Record<string, unknown>[];
  close(): Promise<void>;
}

export async function startHarness(options: { referenceRetry?: ReferenceRetryPolicyConfig; ds?: DataSource } = {}): Promise<Harness> {
  const ds = options.ds ?? (await startDataSource());
  const metrics = new PromMetrics({}, false);
  const logs: Record<string, unknown>[] = [];
  const logger = new JsonLogger({ service: "test" }, "debug", (line) => logs.push(JSON.parse(line)));
  const app = buildApplication({
    dataSource: ds,
    metrics,
    logger,
    referenceRetry: options.referenceRetry ?? { baseDelayMs: 50, maxDelayMs: 200, maxAttempts: 3, ttlMs: 60_000 },
  });
  return {
    ds,
    app,
    metrics,
    logs,
    async close() {
      if (!options.ds && ds.isInitialized) await ds.destroy();
    },
  };
}

export async function metricValue(metrics: PromMetrics, name: string, labels: Record<string, string> = {}): Promise<number> {
  const metric = (await metrics.registry.getMetricsAsJSON()).find((m) => m.name === name);
  if (!metric) return 0;
  return (metric.values as { labels: Record<string, string | number>; value: number }[])
    .filter((v) => Object.entries(labels).every(([k, val]) => String(v.labels[k]) === val))
    .reduce((sum, v) => sum + v.value, 0);
}

export const uuid = () => Bun.randomUUIDv7();
export const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

export interface WalletHandle {
  id: string;
  playerId: string;
}

export async function openWallet(app: Application, amount: string, currency = "BRL"): Promise<WalletHandle> {
  const playerId = uuid();
  const wallet = await app.createWallet.execute({
    playerId,
    initialBalance: Money.from({ amount, currency }),
    requestId: uuid(),
  });
  return { id: wallet.id, playerId };
}

export function wager(
  wallet: WalletHandle,
  kind: ExternalWagerKind | `${ExternalWagerKind}`,
  amount: string,
  overrides: Partial<WagerCommand> & { currency?: string } = {},
): WagerCommand {
  const externalTransactionId = overrides.externalTransactionId ?? `ext-${uuid()}`;
  const providerId = overrides.providerId ?? "provider-a";
  return {
    providerId,
    externalTransactionId,
    idempotencyKey: overrides.idempotencyKey ?? `${providerId}:${externalTransactionId}`,
    playerId: overrides.playerId ?? wallet.playerId,
    walletId: overrides.walletId ?? wallet.id,
    roundId: overrides.roundId ?? "round-1",
    gameId: overrides.gameId ?? "fortune-chimp",
    kind: kind as ExternalWagerKind,
    money: overrides.money ?? Money.from({ amount, currency: overrides.currency ?? "BRL" }),
    referenceExternalTransactionId: overrides.referenceExternalTransactionId,
  };
}

export const httpCtx = (): ExecutionContext => {
  const requestId = uuid();
  return { source: "http", requestId, correlationId: requestId };
};

export function interleavingUnitOfWork(
  inner: UnitOfWork,
  after: "transactions.findByIdempotencyKey" | "rejections.findByIdempotencyKey",
  between: () => Promise<void>,
): UnitOfWork {
  let done = false;
  return {
    read: (work) => inner.read(work),
    run: (work) =>
      inner.run((scope) => {
        const [repo, method] = after.split(".") as ["transactions" | "rejections", string];
        const target = scope[repo] as unknown as Record<string, unknown>;
        const wrapped = new Proxy(target, {
          get(obj, prop, receiver) {
            const value = Reflect.get(obj, prop, receiver);
            if (prop !== method || typeof value !== "function") return typeof value === "function" ? value.bind(obj) : value;
            return async (...args: unknown[]) => {
              const found = await (value as (...a: unknown[]) => Promise<unknown>).apply(obj, args);
              if (!done && found === undefined) {
                done = true;
                await between();
              }
              return found;
            };
          },
        });
        return work({ ...scope, [repo]: wrapped });
      }),
  };
}

/**
 * Wraps a UnitOfWork so a chosen repository call fails inside the SQL
 * transaction — or, with "commit", so the work completes and the transaction
 * then fails (as a COMMIT refused by a deferred constraint would): rollback
 * after the callback has already returned.
 */
export function failingUnitOfWork(
  inner: UnitOfWork,
  failOn: "outbox.enqueue" | "ledger.append" | "commit",
  error = new Error("injected failure"),
): UnitOfWork {
  if (failOn === "commit") {
    return {
      read: (work) => inner.read(work),
      run: (work) =>
        inner.run(async (scope) => {
          await work(scope);
          throw error;
        }),
    };
  }
  return {
    read: (work) => inner.read(work),
    run: (work) =>
      inner.run((scope) => {
        const [repo, method] = failOn.split(".") as ["outbox" | "ledger", string];
        const target = scope[repo] as unknown as Record<string, unknown>;
        const wrapped = new Proxy(target, {
          get(obj, prop, receiver) {
            if (prop === method) {
              return async () => {
                throw error;
              };
            }
            const value = Reflect.get(obj, prop, receiver);
            return typeof value === "function" ? value.bind(obj) : value;
          },
        });
        return work({ ...scope, [repo]: wrapped });
      }),
  };
}
