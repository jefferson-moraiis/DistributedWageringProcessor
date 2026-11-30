import { ConcurrencyConflictError } from "./errors";
import { Metrics } from "./ports";

export interface RetryOptions {
  operation: string;
  maxAttempts: number;
  metrics: Metrics;
}

export async function retryOnConcurrencyConflict<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof ConcurrencyConflictError) || attempt >= options.maxAttempts) {
        throw error;
      }
      options.metrics.retry({ operation: options.operation, reason: error.reason });
      await Bun.sleep(5 + Math.floor(Math.random() * 20) * attempt);
    }
  }
}
