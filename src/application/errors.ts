/**
 * Application-level errors. Each one maps to exactly one class of response
 * (HTTP status / queue decision), so callers never parse messages to decide
 * whether to retry.
 */
export abstract class ApplicationError extends Error {
  abstract readonly code: string;
  /** Can the *same* request succeed if sent again later? */
  abstract readonly retryable: boolean;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Malformed input: never retry as-is. */
export class ValidationError extends ApplicationError {
  readonly code: string;
  readonly retryable = false;

  constructor(
    message: string,
    readonly issues: ValidationIssue[] = [],
    code = "INVALID_PAYLOAD",
  ) {
    super(message);
    this.code = code;
  }
}

/** Same Idempotency-Key, different payload hash. Not a replay. */
export class IdempotencyConflictError extends ApplicationError {
  readonly code = "IDEMPOTENCY_KEY_CONFLICT";
  readonly retryable = false;

  constructor(readonly idempotencyKey: string) {
    super(`idempotency key "${idempotencyKey}" was already used with a different payload`);
  }
}

/** (providerId, externalTransactionId) already recorded under another Idempotency-Key. */
export class ExternalTransactionConflictError extends ApplicationError {
  readonly code = "EXTERNAL_TRANSACTION_CONFLICT";
  readonly retryable = false;

  constructor(
    readonly providerId: string,
    readonly externalTransactionId: string,
  ) {
    super(`transaction ${providerId}/${externalTransactionId} already exists with another idempotency key`);
  }
}

/** A queue message id reused with a different payload. */
export class InboxPayloadConflictError extends ApplicationError {
  readonly code = "INBOX_MESSAGE_CONFLICT";
  readonly retryable = false;

  constructor(readonly messageId: string) {
    super(`message ${messageId} was already consumed with a different payload`);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly code = "WALLET_ALREADY_EXISTS";
  readonly retryable = false;

  constructor(
    readonly playerId?: string,
    readonly currency?: string,
  ) {
    super(
      playerId && currency
        ? `player ${playerId} already has a ${currency} wallet`
        : "a wallet already exists for this player and currency",
    );
  }
}

export class NotFoundError extends ApplicationError {
  readonly retryable = false;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Infrastructure temporarily unavailable (database down, lock wait timeout,
 * statement timeout, queue unreachable). Retrying the same request later is
 * safe and expected.
 */
export class TransientInfrastructureError extends ApplicationError {
  readonly retryable = true;

  constructor(
    readonly code: "DATABASE_UNAVAILABLE" | "LOCK_TIMEOUT" | "STATEMENT_TIMEOUT" | "CONCURRENCY_CONFLICT" | "QUEUE_UNAVAILABLE",
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
  }
}

/**
 * A race lost against a concurrent writer (deadlock, serialization failure,
 * unique violation on an idempotency constraint, optimistic version check).
 * Retried in-process: on retry the use case observes the winner's commit.
 */
export class ConcurrencyConflictError extends ApplicationError {
  readonly code = "CONCURRENCY_CONFLICT";
  readonly retryable = true;

  constructor(
    readonly reason: "deadlock" | "serialization" | "unique_race" | "version_conflict",
    message: string,
    readonly constraint?: string,
  ) {
    super(message);
  }
}

/**
 * The database refused a write because it would break an invariant enforced
 * in the schema (CHECK, trigger, FK). With correct application code this is
 * unreachable; it signals a bug and is never retried.
 */
export class IntegrityViolationError extends ApplicationError {
  readonly code = "INTEGRITY_VIOLATION";
  readonly retryable = false;

  constructor(
    message: string,
    readonly constraint?: string,
    readonly sqlState?: string,
  ) {
    super(message);
  }
}

export type AuthenticationFailure = "missing_token" | "malformed_token" | "invalid_token";

export class AuthenticationError extends ApplicationError {
  readonly code: "UNAUTHENTICATED" | "INVALID_TOKEN";
  readonly retryable = false;

  constructor(
    readonly reason: AuthenticationFailure,
    readonly detail?: string,
  ) {
    super(reason === "missing_token" ? "a bearer access token is required" : "the access token is invalid or expired");
    this.code = reason === "missing_token" ? "UNAUTHENTICATED" : "INVALID_TOKEN";
  }
}

export type AccessDenial = "insufficient_scope" | "provider_mismatch" | "no_access_rule";

export class AccessDeniedError extends ApplicationError {
  readonly code: "INSUFFICIENT_SCOPE" | "PROVIDER_MISMATCH" | "ACCESS_DENIED";
  readonly retryable = false;

  constructor(
    readonly reason: AccessDenial,
    readonly requiredPermissions: readonly string[] = [],
  ) {
    super(
      reason === "insufficient_scope"
        ? "the access token lacks the permission this operation requires"
        : reason === "provider_mismatch"
          ? "the authenticated identity cannot act for this provider"
          : "access denied",
    );
    this.code = reason === "insufficient_scope" ? "INSUFFICIENT_SCOPE" : reason === "provider_mismatch" ? "PROVIDER_MISMATCH" : "ACCESS_DENIED";
  }
}

export class IdentityProviderUnavailableError extends ApplicationError {
  readonly code = "AUTH_UNAVAILABLE";
  readonly retryable = true;

  constructor(
    readonly detail: string,
    override readonly cause?: unknown,
  ) {
    super("access tokens cannot be verified right now");
  }
}
