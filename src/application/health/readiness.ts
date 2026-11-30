import { HealthIndicator } from "../ports";

export interface DependencyStatus {
  status: "up" | "down";
  latencyMs?: number;
  error?: string;
}

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, DependencyStatus>;
}

/**
 * Readiness = every indicator answers within the timeout. Indicators are
 * injected, so adding a dependency check never changes this class (OCP).
 */
export class ReadinessCheck {
  constructor(
    private readonly indicators: readonly HealthIndicator[],
    private readonly timeoutMs = 2_000,
  ) {}

  async run(): Promise<ReadinessReport> {
    const results = await Promise.all(this.indicators.map(async (i) => [i.name, await this.probe(i)] as const));
    return {
      ready: results.every(([, r]) => r.status === "up"),
      checks: Object.fromEntries(results),
    };
  }

  private async probe(indicator: HealthIndicator): Promise<DependencyStatus> {
    const started = performance.now();
    try {
      await Promise.race([
        indicator.check(),
        Bun.sleep(this.timeoutMs).then(() => Promise.reject(new Error(`timed out after ${this.timeoutMs}ms`))),
      ]);
      return { status: "up", latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      return { status: "down", error: error instanceof Error ? error.message : String(error) };
    }
  }
}
