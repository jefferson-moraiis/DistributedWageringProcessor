import { Catch, HttpException } from "@nestjs/common";
import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";
import type { Request, Response } from "express";
import {
  ApplicationError,
  ConcurrencyConflictError,
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  InboxPayloadConflictError,
  IntegrityViolationError,
  NotFoundError,
  TransientInfrastructureError,
  ValidationError,
  WalletAlreadyExistsError,
} from "../../application/errors";
import type { Logger } from "../../application/ports";
import { WagerResult } from "../../application/wagering/wager-command";
import { DomainError } from "../../domain/shared/domain-error";
import { WagerTransactionStatus } from "../../domain/wagering/wager-transaction";

/*
 * HTTP status contract (same meaning on every endpoint):
 *
 *   200  read ok / idempotent replay of a PROCESSED transaction / reconciliation
 *   201  created (wallet, newly PROCESSED transaction)
 *   202  accepted, processing pending (PENDING_REFERENCE)
 *   400  invalid payload (schema, money, missing Idempotency-Key, cursor)   -> fix, do not resend as-is
 *   401/403 reserved for authentication / provider identity
 *   404  resource not found
 *   409  conflict (idempotency key or external id reused with another payload, duplicate wallet)
 *   422  business rejection (status REJECTED + failureCode)                  -> replay returns the same
 *   500  permanent failure (status FAILED) or unexpected error
 *   503  transient infrastructure failure (Retry-After)                      -> safe to resend the same request
 */

export interface ErrorBody {
  error: { code: string; message: string; retryable: boolean; details?: unknown };
  correlationId?: string | undefined;
}

export function statusForWagerResult(result: WagerResult): number {
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return result.idempotentReplay ? 200 : 201;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    case WagerTransactionStatus.Rejected:
      return 422;
    case WagerTransactionStatus.Failed:
      return 500;
  }
}

export function mapError(error: unknown): { status: number; body: ErrorBody; retryAfter?: number } {
  const body = (code: string, message: string, retryable: boolean, details?: unknown): ErrorBody => ({
    error: details === undefined ? { code, message, retryable } : { code, message, retryable, details },
  });

  if (error instanceof ValidationError) {
    return { status: 400, body: body(error.code, error.message, false, error.issues.length ? error.issues : undefined) };
  }
  if (error instanceof DomainError) {
    return { status: 400, body: body(error.code, error.message, false) };
  }
  if (error instanceof NotFoundError) {
    return { status: 404, body: body(error.code, error.message, false) };
  }
  if (
    error instanceof IdempotencyConflictError ||
    error instanceof ExternalTransactionConflictError ||
    error instanceof InboxPayloadConflictError ||
    error instanceof WalletAlreadyExistsError
  ) {
    return { status: 409, body: body(error.code, error.message, false) };
  }
  if (error instanceof TransientInfrastructureError || error instanceof ConcurrencyConflictError) {
    return { status: 503, body: body(error.code, "temporarily unavailable, retry with the same Idempotency-Key", true), retryAfter: 1 };
  }
  if (error instanceof IntegrityViolationError) {
    return { status: 500, body: body(error.code, "integrity violation", false) };
  }
  if (error instanceof ApplicationError) {
    return { status: 500, body: body(error.code, error.message, error.retryable) };
  }
  const parseFailure = error as { type?: string; status?: number };
  if (parseFailure?.type === "entity.parse.failed") {
    return { status: 400, body: body("INVALID_JSON", "request body is not valid JSON", false) };
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    const code = status === 404 ? "ROUTE_NOT_FOUND" : status === 413 ? "PAYLOAD_TOO_LARGE" : `HTTP_${status}`;
    return { status, body: body(code, error.message, status >= 500) };
  }
  return { status: 500, body: body("INTERNAL_ERROR", "unexpected error", false) };
}

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { correlationId?: string }>();
    const { status, body, retryAfter } = mapError(exception);
    body.correlationId = req.correlationId;
    if (status >= 500) {
      this.logger.error("request failed", {
        status,
        errorCode: body.error.code,
        error: exception instanceof Error ? exception.message : String(exception),
      });
    }
    if (retryAfter) res.setHeader("Retry-After", String(retryAfter));
    res.status(status).json(body);
  }
}
