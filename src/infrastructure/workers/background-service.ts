/**
 * Anything that runs in the background next to the HTTP server (SQS
 * consumer, outbox relay, schedulers). The lifecycle only knows this
 * interface, so a new worker is added without touching it.
 */
export interface BackgroundService {
  readonly name: string;
  start(): void;
  /** Stops taking new work and resolves when the current unit of work is done. */
  stop(): Promise<void>;
}
