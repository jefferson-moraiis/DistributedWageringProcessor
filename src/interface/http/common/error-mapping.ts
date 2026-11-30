import { HttpException } from "@nestjs/common";
import {
  AccessDeniedError,
  ApplicationError,
  AuthenticationError,
  ConcurrencyConflictError,
  ExternalTransactionConflictError,
  IdempotencyConflictError,
  IdentityProviderUnavailableError,
  InboxPayloadConflictError,
  IntegrityViolationError,
  NotFoundError,
  TransientInfrastructureError,
  ValidationError,
  WalletAlreadyExistsError,
} from "../../../application/errors";
import { DomainError } from "../../../domain/shared/domain-error";

export interface ErrorBody {
  error: { code: string; message: string; retryable: boolean; details?: unknown };
  requestId?: string | undefined;
  correlationId?: string | undefined;
}

const REALM = 'Bearer realm="wagering-api"';

export interface MappedError {
  status: number;
  body: ErrorBody;
  retryAfter?: number;
  headers?: Record<string, string>;
}

export function mapError(error: unknown): MappedError {
  const body = (code: string, message: string, retryable: boolean, details?: unknown): ErrorBody => ({
    error: details === undefined ? { code, message, retryable } : { code, message, retryable, details },
  });

  if (error instanceof AuthenticationError) {
    const challenge = error.reason === "missing_token" ? REALM : `${REALM}, error="invalid_token"`;
    return { status: 401, body: body(error.code, error.message, false), headers: { "WWW-Authenticate": challenge } };
  }
  if (error instanceof AccessDeniedError) {
    const scope = error.requiredPermissions.length ? `, scope="${error.requiredPermissions.join(" ")}"` : "";
    const challenge = error.reason === "insufficient_scope" ? `${REALM}, error="insufficient_scope"${scope}` : undefined;
    return { status: 403, body: body(error.code, error.message, false), ...(challenge ? { headers: { "WWW-Authenticate": challenge } } : {}) };
  }
  if (error instanceof IdentityProviderUnavailableError) {
    return { status: 503, body: body(error.code, error.message, true), retryAfter: 5 };
  }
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
