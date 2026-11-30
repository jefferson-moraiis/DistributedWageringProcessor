/**
 * Stable, machine-readable reasons attached to REJECTED and FAILED
 * transactions. Providers branch on these, so values are part of the public
 * contract: never rename one, only add new ones.
 */
export enum FailureCode {
  // ---- business rejections (status REJECTED) -----------------------------
  /** BET larger than the available balance. */
  InsufficientFunds = "INSUFFICIENT_FUNDS",
  /** ROLLBACK of a credit (WIN/REFUND) whose amount was already spent. */
  ReversalInsufficientFunds = "REVERSAL_INSUFFICIENT_FUNDS",
  /** Operation currency differs from the wallet currency. */
  CurrencyMismatch = "CURRENCY_MISMATCH",
  /** playerId in the request does not own walletId. */
  PlayerWalletMismatch = "PLAYER_WALLET_MISMATCH",
  /** walletId does not exist (only reachable through the queue; HTTP answers 422 without persisting). */
  WalletNotFound = "WALLET_NOT_FOUND",
  /** Referenced transaction never arrived within the retry budget. */
  ReferenceNotFound = "REFERENCE_NOT_FOUND",
  /** Reference belongs to another player, wallet, currency or round. */
  ReferenceMismatch = "REFERENCE_MISMATCH",
  /** Reference kind not allowed (e.g. REFUND of a WIN, ROLLBACK of a LOSS). */
  InvalidReferenceKind = "INVALID_REFERENCE_KIND",
  /** Reference exists but ended REJECTED or FAILED. */
  ReferenceNotProcessed = "REFERENCE_NOT_PROCESSED",
  /** Reference was already reversed by a REFUND or ROLLBACK. */
  ReferenceAlreadyReversed = "REFERENCE_ALREADY_REVERSED",
  /** REFUND/ROLLBACK amount differs from the referenced amount (partial reversal is out of scope). */
  ReversalAmountMismatch = "REVERSAL_AMOUNT_MISMATCH",
  /** The credit would take the balance past the largest persistable amount (numeric(20,2)). */
  BalanceLimitExceeded = "BALANCE_LIMIT_EXCEEDED",

  // ---- permanent infrastructure failures (status FAILED) ------------------
  /** The queue delivered the message more times than allowed and every attempt failed transiently. */
  ProcessingRetriesExhausted = "PROCESSING_RETRIES_EXHAUSTED",
}

export type FailureCategory = "business" | "infrastructure";

export interface FailureCodeDescriptor {
  category: FailureCategory;
  /**
   * What the provider should do. Resending the *same* idempotency key always
   * replays the stored result, so "resend" always means a new transaction.
   */
  providerAction: "do-not-resend" | "fix-payload" | "resend-as-new-transaction";
}

export const FAILURE_CODES: Readonly<Record<FailureCode, FailureCodeDescriptor>> = {
  [FailureCode.InsufficientFunds]: { category: "business", providerAction: "do-not-resend" },
  [FailureCode.ReversalInsufficientFunds]: { category: "business", providerAction: "do-not-resend" },
  [FailureCode.CurrencyMismatch]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.PlayerWalletMismatch]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.WalletNotFound]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.ReferenceNotFound]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.ReferenceMismatch]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.InvalidReferenceKind]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.ReferenceNotProcessed]: { category: "business", providerAction: "do-not-resend" },
  [FailureCode.ReferenceAlreadyReversed]: { category: "business", providerAction: "do-not-resend" },
  [FailureCode.ReversalAmountMismatch]: { category: "business", providerAction: "fix-payload" },
  [FailureCode.BalanceLimitExceeded]: { category: "business", providerAction: "do-not-resend" },
  [FailureCode.ProcessingRetriesExhausted]: { category: "infrastructure", providerAction: "resend-as-new-transaction" },
};

export function isBusinessFailure(code: FailureCode): boolean {
  return FAILURE_CODES[code].category === "business";
}
