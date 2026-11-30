import { HealthIndicator, Logger } from "../ports";

export interface DependencyStatus {
  status: "up" | "down";
  latencyMs?: number;
  /** Stable code only; the driver's message goes to the log, never to the public answer (A4-F05). */
  error?: "unavailable" | "timeout";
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
    private readonly logger: Logger,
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
    let timer: Timer | undefined;
    const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), this.timeoutMs)));
    try {
      if ((await Promise.race([indicator.check().then(() => "ok" as const), timeout])) === "timeout") {
        this.logger.warn("readiness check timed out", { dependency: indicator.name, timeoutMs: this.timeoutMs });
        return { status: "down", error: "timeout" };
      }
      return { status: "up", latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      this.logger.warn("readiness check failed", {
        dependency: indicator.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: "down", error: "unavailable" };
    } finally {
      clearTimeout(timer);
    }
  }
}
