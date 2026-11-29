export interface ReferenceRetryPolicyConfig {
  /** Delay before the first re-evaluation. */
  baseDelayMs: number;
  /** Upper bound for a single delay. */
  maxDelayMs: number;
  /** Re-evaluations allowed after the first one. */
  maxAttempts: number;
  /** Hard deadline measured from the transaction's creation. */
  ttlMs: number;
}

export interface ReferenceRetryDecision {
  exhausted: boolean;
  nextAttemptAt: Date;
}

/**
 * Exponential backoff for PENDING_REFERENCE transactions.
 *
 * delay(n) = min(base * 2^n, max), where n is the number of re-evaluations
 * already performed. The budget ends when either the attempt count or the TTL
 * is reached, whichever comes first.
 */
export class ReferenceRetryPolicy {
  constructor(private readonly config: ReferenceRetryPolicyConfig) {}

  static readonly defaults: ReferenceRetryPolicyConfig = {
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
    maxAttempts: 10,
    ttlMs: 15 * 60_000,
  };

  delayFor(attemptsSoFar: number): number {
    const exponent = Math.min(attemptsSoFar, 30);
    return Math.min(this.config.baseDelayMs * 2 ** exponent, this.config.maxDelayMs);
  }

  /** Called when a transaction is first parked: never exhausted. */
  first(now: Date): ReferenceRetryDecision {
    return { exhausted: false, nextAttemptAt: new Date(now.getTime() + this.delayFor(0)) };
  }

  /**
   * Called after a re-evaluation that still did not find the reference.
   * `attemptsSoFar` counts re-evaluations before the current one.
   */
  next(attemptsSoFar: number, createdAt: Date, now: Date): ReferenceRetryDecision {
    const attempts = attemptsSoFar + 1;
    const expired = now.getTime() - createdAt.getTime() >= this.config.ttlMs;
    const nextAttemptAt = new Date(now.getTime() + this.delayFor(attempts));
    return { exhausted: expired || attempts >= this.config.maxAttempts, nextAttemptAt };
  }
}
