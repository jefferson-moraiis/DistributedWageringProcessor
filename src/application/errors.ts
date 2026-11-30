export abstract class ApplicationError extends Error {
  abstract readonly code: string;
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

export class IdempotencyConflictError extends ApplicationError {
  readonly code = "IDEMPOTENCY_KEY_CONFLICT";
  readonly retryable = false;

  constructor(readonly idempotencyKey: string) {
    super(`idempotency key "${idempotencyKey}" was already used with a different payload`);
  }
}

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
