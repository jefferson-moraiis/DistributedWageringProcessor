import { ReferenceRetryDecision } from "../../domain/wagering/reference-retry-policy";
import { settleWagerTransaction, SettlementOutcome } from "../../domain/wagering/wager-settlement";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";
import { IdGenerator, TransactionScope } from "../ports";
import { WagerDecisionRecorder } from "./decision-recorder";
import { ExecutionContext } from "./wager-command";

export interface DecisionRequest {
  /** Undecided transaction (PENDING or PENDING_REFERENCE) of `wallet`. */
  tx: WagerTransaction;
  /** Locked by the caller in this same scope. */
  wallet: Wallet;
  /** The caller's retry step: `first` for a new transaction, `next` for a re-evaluation. */
  retry: ReferenceRetryDecision;
  /** INSERT (no row yet) or UPDATE (PENDING from intake, or PENDING_REFERENCE). */
  isNew: boolean;
  ctx: ExecutionContext;
  at: Date;
}

/**
 * The part of a decision that is the same for the first evaluation (submit)
 * and every later one (pending-reference worker): resolve the reference,
 * build the input of the pure `settleWagerTransaction`, and record the
 * outcome — all through the caller's TransactionScope, so in the caller's
 * SQL transaction. Locks, the source status and the retry step stay with the
 * caller; only the decision itself is shared, so the two paths cannot drift.
 */
export class WagerDecider {
  constructor(
    private readonly ids: IdGenerator,
    private readonly recorder: WagerDecisionRecorder,
  ) {}

  async decide(scope: TransactionScope, req: DecisionRequest): Promise<SettlementOutcome> {
    const { tx, wallet } = req;
    const reference = tx.referenceExternalTransactionId
      ? await scope.transactions.findByExternalId(tx.providerId, tx.referenceExternalTransactionId)
      : undefined;
    const referenceAlreadyReversed = reference ? await scope.transactions.isReversed(reference.id) : false;

    const expectedWalletVersion = wallet.version;
    const previousStatus = tx.status;
    const outcome = settleWagerTransaction({
      transaction: tx,
      wallet,
      reference,
      referenceAlreadyReversed,
      retry: req.retry,
      ledgerEntryId: this.ids.next(),
      at: req.at,
    });

    await this.recorder.record(scope, {
      tx,
      wallet,
      expectedWalletVersion,
      outcome,
      isNew: req.isNew,
      previousStatus,
      ctx: req.ctx,
      at: req.at,
    });
    return outcome;
  }
}
