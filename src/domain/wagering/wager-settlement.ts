import { LedgerDirection, WalletLedgerEntry } from "../ledger/wallet-ledger-entry";
import { DomainInvariantError } from "../shared/domain-error";
import { Wallet } from "../wallet/wallet";
import { FailureCode } from "./failure-code";
import { ReferenceRetryDecision } from "./reference-retry-policy";
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from "./wager-transaction";

export interface SettlementInput {
  /** PENDING (first evaluation) or PENDING_REFERENCE (re-evaluation). */
  transaction: WagerTransaction;
  /** The wallet named by the transaction, already locked by the caller. */
  wallet: Wallet;
  /** Resolved by (providerId, referenceExternalTransactionId); undefined when absent or not provided. */
  reference: WagerTransaction | undefined;
  /** True when a PROCESSED REFUND/ROLLBACK already points at `reference`. */
  referenceAlreadyReversed: boolean;
  /** Decides what happens if the reference is still missing. */
  retry: ReferenceRetryDecision;
  ledgerEntryId: string;
  at: Date;
}

export type SettlementOutcome =
  | { type: "processed"; ledgerEntry: WalletLedgerEntry | null }
  | { type: "rejected"; code: FailureCode }
  | { type: "pending_reference" };

type Verdict = { type: "ok" } | { type: "reject"; code: FailureCode } | { type: "wait" };

/**
 * Applies the wagering rules (README §7) to one transaction against one
 * locked wallet. Pure domain logic: no I/O, deterministic for a given input.
 *
 * Mutates `wallet` and `transaction` (status transition) and returns what
 * happened so the caller can persist it and emit the matching events.
 */
export function settleWagerTransaction(input: SettlementInput): SettlementOutcome {
  const { transaction: tx, wallet, at } = input;

  if (tx.isTerminal()) {
    throw new DomainInvariantError(`transaction ${tx.id} is already ${tx.status}`);
  }
  if (tx.walletId !== wallet.id) {
    throw new DomainInvariantError(`transaction ${tx.id} does not target wallet ${wallet.id}`);
  }

  const verdict = evaluate(input);

  if (verdict.type === "reject") {
    tx.reject(verdict.code, at, wallet.balance);
    return { type: "rejected", code: verdict.code };
  }

  if (verdict.type === "wait") {
    if (input.retry.exhausted) {
      tx.reject(FailureCode.ReferenceNotFound, at, wallet.balance);
      return { type: "rejected", code: FailureCode.ReferenceNotFound };
    }
    if (tx.status === WagerTransactionStatus.Pending) {
      tx.markPendingReference(wallet.balance, input.retry.nextAttemptAt, at);
    } else {
      tx.scheduleReferenceRetry(input.retry.nextAttemptAt, at);
    }
    return { type: "pending_reference" };
  }

  // verdict ok: apply the balance effect.
  if (!tx.affectsBalance()) {
    tx.markProcessed(input.reference?.id, at, wallet.balance);
    return { type: "processed", ledgerEntry: null };
  }

  const direction = tx.ledgerDirectionFor(input.reference);
  if (direction === LedgerDirection.Debit && !wallet.canDebit(tx.money)) {
    const code =
      tx.kind === WagerTransactionKind.Rollback ? FailureCode.ReversalInsufficientFunds : FailureCode.InsufficientFunds;
    tx.reject(code, at, wallet.balance);
    return { type: "rejected", code };
  }
  // A valid credit can still overflow the balance column: decide it here, so
  // it is a stable, auditable rejection instead of an error that leaves the
  // transaction PENDING and is retried forever (SOL-05).
  if (direction === LedgerDirection.Credit && !wallet.canCredit(tx.money)) {
    tx.reject(FailureCode.BalanceLimitExceeded, at, wallet.balance);
    return { type: "rejected", code: FailureCode.BalanceLimitExceeded };
  }

  const ledgerEntry = wallet.move(direction, {
    ledgerEntryId: input.ledgerEntryId,
    transactionId: tx.id,
    money: tx.money,
    at,
  });
  tx.markProcessed(input.reference?.id, at, wallet.balance);
  return { type: "processed", ledgerEntry };
}

function evaluate(input: SettlementInput): Verdict {
  const { transaction: tx, wallet, reference } = input;

  if (tx.playerId !== wallet.playerId) {
    return { type: "reject", code: FailureCode.PlayerWalletMismatch };
  }
  if (tx.money.currency !== wallet.currency) {
    return { type: "reject", code: FailureCode.CurrencyMismatch };
  }
  if (!tx.hasReference()) {
    return { type: "ok" };
  }

  // A reference that does not exist yet, or exists but is itself still
  // undecided, means "wait": the outcome cannot be known yet.
  if (
    !reference ||
    reference.status === WagerTransactionStatus.Pending ||
    reference.status === WagerTransactionStatus.PendingReference
  ) {
    return { type: "wait" };
  }

  if (
    reference.providerId !== tx.providerId ||
    reference.playerId !== tx.playerId ||
    reference.walletId !== tx.walletId ||
    reference.money.currency !== tx.money.currency ||
    reference.roundId !== tx.roundId
  ) {
    return { type: "reject", code: FailureCode.ReferenceMismatch };
  }
  if (!tx.allowedReferenceKinds().includes(reference.kind)) {
    return { type: "reject", code: FailureCode.InvalidReferenceKind };
  }
  if (reference.status !== WagerTransactionStatus.Processed) {
    return { type: "reject", code: FailureCode.ReferenceNotProcessed };
  }
  // A reversed BET can neither be reversed again nor settled by a WIN/LOSS.
  if (input.referenceAlreadyReversed) {
    return { type: "reject", code: FailureCode.ReferenceAlreadyReversed };
  }
  if (tx.isReversal() && !tx.money.equals(reference.money)) {
    return { type: "reject", code: FailureCode.ReversalAmountMismatch };
  }
  return { type: "ok" };
}
