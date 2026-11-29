import { ConcurrencyConflictError } from "./errors";
import { Metrics } from "./ports";

export interface RetryOptions {
  operation: string;
  maxAttempts: number;
  metrics: Metrics;
}

/**
 * Re-runs `fn` when it lost a race (deadlock, serialization failure,
 * idempotency unique violation, optimistic version check). Each attempt is a
 * fresh SQL transaction, so the retry observes whatever the winner committed:
 * a duplicate becomes a replay instead of a second effect.
 */
export async function retryOnConcurrencyConflict<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof ConcurrencyConflictError) || attempt >= options.maxAttempts) {
        throw error;
      }
      options.metrics.retry({ operation: options.operation, reason: error.reason });
      // Small jittered pause so racing writers do not collide again in lockstep.
      await Bun.sleep(5 + Math.floor(Math.random() * 20) * attempt);
    }
  }
}
