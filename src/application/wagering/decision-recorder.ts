import { IntegrationEvent } from "../../domain/messaging/integration-event";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from "../../domain/wagering/events";
import { SettlementOutcome } from "../../domain/wagering/wager-settlement";
import { WagerTransaction, WagerTransactionStatus } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";
import { IdGenerator, TransactionScope } from "../ports";
import { eventContextFor, ExecutionContext } from "./wager-command";

export interface DecisionToRecord {
  tx: WagerTransaction;
  wallet: Wallet;
  expectedWalletVersion: number;
  outcome: SettlementOutcome;
  isNew: boolean;
  previousStatus: WagerTransactionStatus;
  ctx: ExecutionContext;
  at: Date;
}

export class WagerDecisionRecorder {
  constructor(private readonly ids: IdGenerator) {}

  async record(scope: TransactionScope, d: DecisionToRecord): Promise<void> {
    const { tx, wallet, outcome } = d;

    if (d.isNew) {
      await scope.transactions.insert(tx);
    } else {
      await scope.transactions.update(tx);
    }

    if (outcome.type === "processed" && outcome.ledgerEntry) {
      await scope.wallets.update(wallet, d.expectedWalletVersion);
      await scope.ledger.append(outcome.ledgerEntry);
    }

    const events: IntegrationEvent<unknown>[] = [];
    if (outcome.type === "processed") {
      events.push(WagerTransactionProcessed.from(tx, this.eventContext(d)));
      if (outcome.ledgerEntry) {
        events.push(WalletBalanceChanged.from(wallet, outcome.ledgerEntry, this.eventContext(d)));
      }
    } else if (outcome.type === "rejected") {
      events.push(WagerTransactionRejected.from(tx, this.eventContext(d)));
    } else if (d.previousStatus === WagerTransactionStatus.Pending) {
      events.push(WagerTransactionPendingReference.from(tx, this.eventContext(d)));
    }
    if (events.length) {
      await scope.outbox.enqueue(events.map((e) => OutboxMessage.enqueue(e)));
    }

    if (tx.isTerminal()) {
      await scope.transactions.wakeDependents(tx.providerId, tx.externalTransactionId, tx.walletId, d.at);
    }
  }

  private eventContext(d: DecisionToRecord) {
    return eventContextFor(d.ctx, this.ids.next(), d.at);
  }
}
