import { ApplicationError } from "../../application/errors";
import { DomainError } from "../../domain/shared/domain-error";

export type Disposition =
  | { type: "retry"; delaySeconds: number; reason: string }
  | { type: "dead-letter"; reason: string; recordFailure: boolean };

export interface RetryBudget {
  maxAttempts: number;
  retryBaseSeconds: number;
  retryMaxSeconds: number;
}

export function classifyFailure(error: unknown, receiveCount: number, budget: RetryBudget): Disposition {
  if (error instanceof DomainError || (error instanceof ApplicationError && !error.retryable)) {
    return { type: "dead-letter", reason: error.code, recordFailure: false };
  }
  const reason = error instanceof ApplicationError ? error.code : "UNEXPECTED_ERROR";
  if (receiveCount >= budget.maxAttempts) {
    return { type: "dead-letter", reason: "RETRIES_EXHAUSTED", recordFailure: true };
  }
  const delaySeconds = Math.min(budget.retryBaseSeconds * 2 ** (receiveCount - 1), budget.retryMaxSeconds);
  return { type: "retry", delaySeconds, reason };
}

export function describeError(error: unknown): string {
  if (error instanceof ApplicationError || error instanceof DomainError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
