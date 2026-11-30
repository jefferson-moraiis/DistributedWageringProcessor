import { mkdirSync } from "node:fs";
import type { Subprocess } from "bun";
import { bearerFor } from "./api";
import { LOG_DIR, ROOT, TEST_ENV } from "./env";
import { testIdentityProvider } from "./identity";

export interface Instance {
  name: string;
  url: string;
  proc: Subprocess;
  logFile: string;
  /** Resolves with the exit code. */
  exited: Promise<number>;
  stop(signal?: "SIGTERM" | "SIGKILL"): Promise<number>;
  metric(name: string, labels?: Record<string, string>): Promise<number>;
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = server.port;
  server.stop(true);
  return port as number;
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // not yet
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Environment shared by every spawned instance in tests: fast polling, short timeouts. */
export const FAST_ENV: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "info",
  DATABASE_URL: TEST_ENV.databaseUrl,
  AWS_ENDPOINT_URL: TEST_ENV.awsEndpoint,
  DB_POOL_SIZE: "10",
  SQS_WAIT_TIME_SECONDS: "1",
  SQS_RETRY_BASE_SECONDS: "1",
  SQS_RETRY_MAX_SECONDS: "2",
  SHUTDOWN_TIMEOUT_MS: "5000",
  OUTBOX_POLL_INTERVAL_MS: "100",
  OUTBOX_LEASE_MS: "3000",
  PENDING_REFERENCE_POLL_INTERVAL_MS: "200",
  PENDING_REFERENCE_LEASE_MS: "3000",
  REFERENCE_RETRY_BASE_MS: "200",
  REFERENCE_RETRY_MAX_MS: "1000",
};

/**
 * Spawns `bun src/main.ts` as a separate OS process — a real instance with
 * its own connection pool, consumer and workers — and waits for /health/ready.
 */
export async function startInstance(name: string, env: Record<string, string> = {}): Promise<Instance> {
  mkdirSync(LOG_DIR, { recursive: true });
  const port = await freePort();
  const logFile = `${LOG_DIR}/${name}-${Date.now()}.log`;
  const identity = (await testIdentityProvider()).env();
  const proc = Bun.spawn(["bun", "src/main.ts"], {
    cwd: ROOT,
    env: { ...process.env, ...FAST_ENV, ...identity, PORT: String(port), INSTANCE_ID: name, ...env },
    stdout: Bun.file(logFile),
    stderr: Bun.file(`${logFile}.err`),
  });
  const url = `http://127.0.0.1:${port}`;
  const exited = proc.exited;
  let dead = false;
  void exited.then(() => {
    dead = true;
  });
  await waitFor(
    async () => {
      if (dead) throw new Error(`${name} exited during startup, see ${logFile}`);
      return (await fetch(`${url}/health/ready`)).ok;
    },
    30_000,
    `${name} to be ready`,
  ).catch(async (error) => {
    proc.kill("SIGKILL");
    throw error;
  });

  return {
    name,
    url,
    proc,
    logFile,
    exited,
    async stop(signal = "SIGTERM") {
      if (!dead) proc.kill(signal);
      return exited;
    },
    async metric(metric, labels = {}) {
      const text = await (await fetch(`${url}/metrics`, { headers: await bearerFor({ service: "metrics-scraper" }) })).text();
      let total = 0;
      for (const line of text.split("\n")) {
        if (!line.startsWith(`${metric}{`) && !line.startsWith(`${metric} `)) continue;
        if (!Object.entries(labels).every(([k, v]) => line.includes(`${k}="${v}"`))) continue;
        total += Number(line.slice(line.lastIndexOf(" ") + 1));
      }
      return total;
    },
  };
}

export async function stopAll(instances: Instance[], signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
  await Promise.all(instances.map((i) => i.stop(signal)));
}
