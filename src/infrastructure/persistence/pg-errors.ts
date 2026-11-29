import { QueryFailedError } from "typeorm";
import {
  ApplicationError,
  ConcurrencyConflictError,
  IntegrityViolationError,
  TransientInfrastructureError,
  WalletAlreadyExistsError,
} from "../../application/errors";
import { DomainError } from "../../domain/shared/domain-error";

interface PgErrorLike {
  code?: string;
  constraint?: string;
  message?: string;
}

/** Unique constraints whose violation means "a concurrent writer got there first". */
const RACE_CONSTRAINTS = new Set([
  "wt_idempotency_key_uq",
  "wt_provider_external_uq",
  "wt_single_reversal_uq",
  "inbox_messages_pk",
  "le_wallet_version_uq",
  "le_transaction_wallet_uq",
]);

const CONNECTION_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE", "EHOSTUNREACH"]);

function driverError(error: unknown): PgErrorLike | undefined {
  if (error instanceof QueryFailedError) {
    return (error as QueryFailedError & { driverError?: PgErrorLike }).driverError ?? (error as PgErrorLike);
  }
  if (error && typeof error === "object" && "code" in error) {
    return error as PgErrorLike;
  }
  return undefined;
}

function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  if (code && CONNECTION_ERROR_CODES.has(code)) return true;
  return /connection terminated|timeout exceeded when trying to connect|connect ECONNREFUSED|Connection is not established|terminating connection/i.test(
    error.message,
  );
}

/**
 * Maps PostgreSQL / driver failures to application errors, by SQLSTATE:
 *   23505 on an idempotency constraint -> ConcurrencyConflictError (retry, becomes a replay)
 *   23505 on wallets_player_currency_uq -> WalletAlreadyExistsError
 *   40001 / 40P01                      -> ConcurrencyConflictError (retry)
 *   55P03 lock_not_available           -> TransientInfrastructureError LOCK_TIMEOUT
 *   57014 query_canceled               -> TransientInfrastructureError STATEMENT_TIMEOUT
 *   08*, 53*, 57P0*, socket errors     -> TransientInfrastructureError DATABASE_UNAVAILABLE
 *   23xxx otherwise (CHECK, FK, trigger) -> IntegrityViolationError (bug; never retried)
 */
export function translateDatabaseError(error: unknown): unknown {
  if (error instanceof ApplicationError || error instanceof DomainError) return error;

  const pg = driverError(error);
  const code = pg?.code;
  if (code) {
    if (code === "23505") {
      if (pg.constraint === "wallets_player_currency_uq") {
        return new WalletAlreadyExistsError();
      }
      if (pg.constraint && RACE_CONSTRAINTS.has(pg.constraint)) {
        return new ConcurrencyConflictError("unique_race", `lost race on ${pg.constraint}`, pg.constraint);
      }
      return new IntegrityViolationError(pg.message ?? "unique violation", pg.constraint, code);
    }
    if (code === "40001") return new ConcurrencyConflictError("serialization", "serialization failure");
    if (code === "40P01") return new ConcurrencyConflictError("deadlock", "deadlock detected");
    if (code === "55P03") return new TransientInfrastructureError("LOCK_TIMEOUT", "timed out waiting for a row lock", error);
    if (code === "57014") return new TransientInfrastructureError("STATEMENT_TIMEOUT", "statement timeout", error);
    if (code.startsWith("08") || code.startsWith("53") || code.startsWith("57P")) {
      return new TransientInfrastructureError("DATABASE_UNAVAILABLE", `database unavailable (${code})`, error);
    }
    if (code.startsWith("23")) {
      return new IntegrityViolationError(pg.message ?? "integrity violation", pg.constraint, code);
    }
  }
  if (isConnectionFailure(error)) {
    return new TransientInfrastructureError("DATABASE_UNAVAILABLE", "database unavailable", error);
  }
  return error;
}
