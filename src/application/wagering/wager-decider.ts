import { ReferenceRetryDecision } from "../../domain/wagering/reference-retry-policy";
import { settleWagerTransaction, SettlementOutcome } from "../../domain/wagering/wager-settlement";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";
import { IdGenerator, TransactionScope } from "../ports";
import { WagerDecisionRecorder } from "./decision-recorder";
import { ExecutionContext } from "./wager-command";

export interface DecisionRequest {
  tx: WagerTransaction;
  wallet: Wallet;
  retry: ReferenceRetryDecision;
  isNew: boolean;
  ctx: ExecutionContext;
  at: Date;
}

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
