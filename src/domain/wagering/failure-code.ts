export enum FailureCode {
  InsufficientFunds = "INSUFFICIENT_FUNDS",
  ReversalInsufficientFunds = "REVERSAL_INSUFFICIENT_FUNDS",
  CurrencyMismatch = "CURRENCY_MISMATCH",
  PlayerWalletMismatch = "PLAYER_WALLET_MISMATCH",
  WalletNotFound = "WALLET_NOT_FOUND",
  ReferenceNotFound = "REFERENCE_NOT_FOUND",
  ReferenceMismatch = "REFERENCE_MISMATCH",
  InvalidReferenceKind = "INVALID_REFERENCE_KIND",
  ReferenceNotProcessed = "REFERENCE_NOT_PROCESSED",
  ReferenceAlreadyReversed = "REFERENCE_ALREADY_REVERSED",
  ReversalAmountMismatch = "REVERSAL_AMOUNT_MISMATCH",
  BalanceLimitExceeded = "BALANCE_LIMIT_EXCEEDED",

  ProcessingRetriesExhausted = "PROCESSING_RETRIES_EXHAUSTED",
}

export type FailureCategory = "business" | "infrastructure";

export interface FailureCodeDescriptor {
  category: FailureCategory;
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
