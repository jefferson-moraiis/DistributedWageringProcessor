import { Logger } from "../../application/ports";

/**
 * Runs `tick` repeatedly. When a tick reports it did a full batch, the next
 * one starts immediately (drain mode); otherwise it waits `intervalMs`.
 * Errors back off exponentially up to 30s so a dead dependency is not hammered.
 */
export class PollingLoop {
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly name: string,
    private readonly intervalMs: number,
    private readonly tick: () => Promise<{ busy: boolean }>,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /** Stops scheduling new ticks and waits for the current one to finish. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
  }

  private async run(): Promise<void> {
    let failures = 0;
    while (this.running) {
      let delay = this.intervalMs;
      try {
        const { busy } = await this.tick();
        failures = 0;
        if (busy) delay = 0;
      } catch (error) {
        failures += 1;
        delay = Math.min(this.intervalMs * 2 ** failures, 30_000);
        this.logger.warn(`${this.name} tick failed`, {
          worker: this.name,
          failures,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (this.running && delay > 0) await this.sleep(delay);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
