import { Logger } from "../application/ports";
import { BackgroundService } from "../infrastructure/workers/background-service";

/**
 * Starts the background services and stops them in stages on SIGTERM:
 * every stage stops in parallel, stages one after the other (stop pulling
 * new work first, drain the outbox last), then the resources are closed.
 */
export class ServiceLifecycle {
  constructor(
    private readonly stages: readonly (readonly BackgroundService[])[],
    private readonly closers: readonly (() => Promise<void> | void)[],
    private readonly logger: Logger,
  ) {}

  start(): void {
    for (const service of this.stages.flat()) service.start();
  }

  async stop(signal?: string): Promise<void> {
    this.logger.info("shutting down", { signal });
    for (const stage of this.stages) {
      await Promise.all(stage.map((s) => s.stop()));
    }
  }

  async close(): Promise<void> {
    for (const close of this.closers) await close();
    this.logger.info("shutdown complete");
  }
}
