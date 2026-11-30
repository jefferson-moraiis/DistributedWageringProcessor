export interface ReferenceRetryPolicyConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  ttlMs: number;
}

export interface ReferenceRetryDecision {
  exhausted: boolean;
  nextAttemptAt: Date;
}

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

  first(now: Date): ReferenceRetryDecision {
    return { exhausted: false, nextAttemptAt: new Date(now.getTime() + this.delayFor(0)) };
  }

  next(attemptsSoFar: number, createdAt: Date, now: Date): ReferenceRetryDecision {
    const attempts = attemptsSoFar + 1;
    const expired = now.getTime() - createdAt.getTime() >= this.config.ttlMs;
    const nextAttemptAt = new Date(now.getTime() + this.delayFor(attempts));
    return { exhausted: expired || attempts >= this.config.maxAttempts, nextAttemptAt };
  }
}
