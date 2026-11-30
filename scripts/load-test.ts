/**
 * bun run test:load
 *
 * Closed-loop HTTP load test against a running deployment (by default the
 * docker compose stack: 3 instances behind nginx on :3000) plus PostgreSQL
 * for the outbox-lag measurement.
 *
 *   BASE_URL       http://localhost:3000
 *   DATABASE_URL   postgres://postgres:postgres@localhost:5432/wagering
 *   DURATION_S     30       measured phase length
 *   CONCURRENCY    32       in-flight requests (virtual users)
 *   WALLETS        200      cold wallets (spread load)
 *   HOT_SHARE      0.2      fraction of requests aimed at a single hot wallet
 *   REPLAY_SHARE   0.1      fraction of requests that resend an earlier request (idempotent replay)
 *
 * Every virtual user loops: pick an operation, send it, record latency and
 * status. Afterwards the script checks the financial invariant through the
 * reconciliation endpoint for every wallet it touched.
 */
import { hostname } from "node:os";
import { Client } from "pg";
import { randomAmount } from "./load-amounts";
import { realmUrl, TokenCache } from "./local-auth";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/wagering";
const DURATION_S = Number(process.env.DURATION_S ?? 30);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 32);
const WALLETS = Number(process.env.WALLETS ?? 200);
const HOT_SHARE = Number(process.env.HOT_SHARE ?? 0.2);
const REPLAY_SHARE = Number(process.env.REPLAY_SHARE ?? 0.1);
const PROVIDERS = (process.env.LOAD_PROVIDERS ?? "provider-a,provider-b").split(",").filter(Boolean);
const tokens = new TokenCache();
const bearer = async (clientId: string) => ({ authorization: `Bearer ${await tokens.get(clientId)}` });

interface Wallet {
  id: string;
  playerId: string;
}
interface Sent {
  body: Record<string, unknown>;
  key: string;
  hot: boolean;
  provider: string;
}

const uuid = () => Bun.randomUUIDv7();
const pick = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)]!;

async function post(path: string, body: unknown, clientId: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(await bearer(clientId)), ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function createWallet(amount: string): Promise<Wallet> {
  const playerId = uuid();
  const res = await post("/wallets", { playerId, initialBalance: { amount, currency: "BRL" } }, "wallet-platform");
  if (res.status !== 201) throw new Error(`wallet creation failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { id: res.body.id as string, playerId };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

/** Scrapes /metrics repeatedly (the load balancer rotates replicas) and keeps the latest value per instance. */
async function clusterCounter(name: string, labelFilter: string): Promise<number> {
  const perInstance = new Map<string, number>();
  for (let i = 0; i < 20; i++) {
    const text = await (await fetch(`${BASE_URL}/metrics`, { headers: await bearer("metrics-scraper") })).text();
    for (const line of text.split("\n")) {
      if (!line.startsWith(`${name}{`) || !line.includes(labelFilter)) continue;
      const instance = /instance="([^"]+)"/.exec(line)?.[1] ?? "?";
      const labels = line.slice(0, line.lastIndexOf(" "));
      perInstance.set(`${instance}|${labels}`, Number(line.slice(line.lastIndexOf(" ") + 1)));
    }
  }
  return [...perInstance.values()].reduce((a, b) => a + b, 0);
}

async function main() {
  const ready = await fetch(`${BASE_URL}/health/ready`).catch(() => undefined);
  if (!ready?.ok) throw new Error(`${BASE_URL} is not ready — start it with: docker compose up -d --build`);
  await Promise.all(["wallet-platform", "finance-ops", "metrics-scraper", ...PROVIDERS].map((c) => tokens.get(c))).catch((error) => {
    throw new Error(`cannot get access tokens from ${realmUrl()} (${error instanceof Error ? error.message : error})`);
  });

  console.log(`setting up ${WALLETS} wallets + 1 hot wallet...`);
  const wallets: Wallet[] = [];
  for (let i = 0; i < WALLETS; i += 20) {
    wallets.push(...(await Promise.all(Array.from({ length: Math.min(20, WALLETS - i) }, () => createWallet("100000.00")))));
  }
  const hot = await createWallet("1000000.00");
  const contendedBefore = await clusterCounter("wagering_lock_conflicts_total", 'reason="contended"');

  const latencies: number[] = [];
  const hotLatencies: number[] = [];
  const coldLatencies: number[] = [];
  const statuses = new Map<number, number>();
  const sent: Sent[] = [];
  let transportErrors = 0;
  const startedAt = new Date();
  const deadline = performance.now() + DURATION_S * 1000;

  async function virtualUser() {
    while (performance.now() < deadline) {
      let request: Sent;
      if (sent.length > 0 && Math.random() < REPLAY_SHARE) {
        request = pick(sent);
      } else {
        const isHot = Math.random() < HOT_SHARE;
        const w = isHot ? hot : pick(wallets);
        const externalTransactionId = `load-${uuid()}`;
        const kind = Math.random() < 0.8 ? "BET" : "WIN";
        const provider = pick(PROVIDERS);
        request = {
          hot: isHot,
          provider,
          key: `${provider}:${externalTransactionId}`,
          body: {
            providerId: provider,
            externalTransactionId,
            playerId: w.playerId,
            walletId: w.id,
            roundId: `round-${Math.floor(Math.random() * 1000)}`,
            gameId: "load-game",
            kind,
            money: { amount: randomAmount(100n, 600n), currency: "BRL" },
          },
        };
        sent.push(request);
      }
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE_URL}/wagering/transactions`, {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": request.key, ...(await bearer(request.provider)) },
          body: JSON.stringify(request.body),
        });
        await res.arrayBuffer();
        const elapsed = performance.now() - t0;
        latencies.push(elapsed);
        (request.hot ? hotLatencies : coldLatencies).push(elapsed);
        statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
      } catch {
        transportErrors += 1;
      }
    }
  }

  console.log(`running: ${CONCURRENCY} virtual users for ${DURATION_S}s against ${BASE_URL}...`);
  const t0 = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, virtualUser));
  const elapsedS = (performance.now() - t0) / 1000;

  // Let the outbox drain before measuring its lag.
  await Bun.sleep(3_000);
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  const lag = await db.query(
    `SELECT count(*)::int AS events,
            count(*) FILTER (WHERE published_at IS NULL)::int AS unpublished,
            percentile_cont(0.5)  WITHIN GROUP (ORDER BY extract(epoch FROM published_at - occurred_at) * 1000) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM published_at - occurred_at) * 1000) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM published_at - occurred_at) * 1000) AS p99,
            max(extract(epoch FROM published_at - occurred_at) * 1000) AS max
       FROM outbox_messages WHERE occurred_at >= $1`,
    [startedAt],
  );
  await db.end();
  const contended = (await clusterCounter("wagering_lock_conflicts_total", 'reason="contended"')) - contendedBefore;

  console.log("verifying ledger invariant on every wallet...");
  let inconsistent = 0;
  for (const w of [hot, ...wallets]) {
    const res = await post(`/wallets/${w.id}/reconciliation`, {}, "finance-ops");
    if (res.body.consistent !== true) inconsistent += 1;
  }

  const ms = (n: number) => `${n.toFixed(1)} ms`;
  const sorted = [...latencies].sort((a, b) => a - b);
  const sortedHot = [...hotLatencies].sort((a, b) => a - b);
  const sortedCold = [...coldLatencies].sort((a, b) => a - b);
  const split = (xs: number[]) => `p50 ${ms(percentile(xs, 50))} · p95 ${ms(percentile(xs, 95))} · p99 ${ms(percentile(xs, 99))}`;
  const total = latencies.length + transportErrors;
  const count = (pred: (s: number) => boolean) => [...statuses].filter(([s]) => pred(s)).reduce((a, [, n]) => a + n, 0);
  const errors5xx = count((s) => s >= 500);
  const l = lag.rows[0];

  console.log(`
## Load test — ${new Date().toISOString()}

| | |
|---|---|
| Host | ${hostname()} · ${navigator.hardwareConcurrency} CPUs · Bun ${Bun.version} |
| Target | ${BASE_URL} |
| Load | ${CONCURRENCY} closed-loop virtual users, ${DURATION_S}s, ${WALLETS} cold wallets + 1 hot (${HOT_SHARE * 100}% of traffic), ${REPLAY_SHARE * 100}% replays |
| Auth | OAuth2 client credentials from ${realmUrl()}; providers ${PROVIDERS.join(", ")}; ${tokens.issued} access tokens issued in the whole run, reused while valid |
| Requests | ${total} in ${elapsedS.toFixed(1)}s → **${(latencies.length / elapsedS).toFixed(0)} req/s** |
| Latency (all) | p50 ${ms(percentile(sorted, 50))} · p95 ${ms(percentile(sorted, 95))} · p99 ${ms(percentile(sorted, 99))} · max ${ms(sorted.at(-1) ?? 0)} |
| Latency (cold wallets) | ${split(sortedCold)} (${sortedCold.length} req) |
| Latency (hot wallet) | ${split(sortedHot)} (${sortedHot.length} req) |
| Status codes | ${[...statuses].sort(([a], [b]) => a - b).map(([s, n]) => `${s}: ${n}`).join(" · ")} |
| Error rate (5xx + transport) | ${(((errors5xx + transportErrors) / Math.max(total, 1)) * 100).toFixed(2)}% (${errors5xx} 5xx, ${transportErrors} transport) |
| Lock contention | ${contended} wallet-lock waits (\`wagering_lock_conflicts_total{reason="contended"}\`) |
| Outbox lag | ${l.events} events · p50 ${ms(Number(l.p50 ?? 0))} · p95 ${ms(Number(l.p95 ?? 0))} · p99 ${ms(Number(l.p99 ?? 0))} · max ${ms(Number(l.max ?? 0))} · unpublished after 3s: ${l.unpublished} |
| Invariant | ${inconsistent === 0 ? "all" : `${inconsistent} NOT`} ${wallets.length + 1} wallets consistent (balance == ledger) |
`);
  if (inconsistent > 0) process.exit(1);
}

await main();
