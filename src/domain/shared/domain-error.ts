/**
 * Base class for every error raised by the domain layer.
 *
 * `code` is stable and machine readable; the message is for humans only.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Malformed monetary input (NaN, scientific notation, >2 decimals, negative input...). */
export class InvalidMoneyError extends DomainError {
  readonly code = "INVALID_MONEY";
}

/** Arithmetic or comparison between two different currencies. */
export class CurrencyMismatchError extends DomainError {
  readonly code = "CURRENCY_MISMATCH";

  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`currency mismatch: expected ${expected}, got ${actual}`);
  }
}

/** A debit would leave the wallet with a negative balance. */
export class InsufficientFundsError extends DomainError {
  readonly code = "INSUFFICIENT_FUNDS";
}

/** A wager transaction could not be created because its props break a domain rule. */
export class InvalidWagerTransactionError extends DomainError {
  readonly code = "INVALID_WAGER_TRANSACTION";
}

/**
 * Attempt to move a transaction out of a terminal state (or through a
 * transition that is not allowed). This is a programming error, not a
 * business path: callers must check the state first.
 */
export class InvalidTransactionStateError extends DomainError {
  readonly code = "INVALID_TRANSACTION_STATE";
}

/** A ledger entry whose arithmetic does not add up. */
export class UnbalancedLedgerEntryError extends DomainError {
  readonly code = "UNBALANCED_LEDGER_ENTRY";
}

/** Any other broken invariant (wrong wallet, wrong version, ...). */
export class DomainInvariantError extends DomainError {
  readonly code = "DOMAIN_INVARIANT_VIOLATION";
}
