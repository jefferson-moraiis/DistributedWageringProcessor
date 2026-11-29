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
import { ExecutionContext } from "./wager-command";

export interface DecisionToRecord {
  tx: WagerTransaction;
  wallet: Wallet;
  /** Wallet version read under the row lock, before settlement. */
  expectedWalletVersion: number;
  outcome: SettlementOutcome;
  /** INSERT for a new transaction, UPDATE for a re-evaluated PENDING_REFERENCE one. */
  isNew: boolean;
  /** Status before settlement (to emit PendingReference only when first parked). */
  previousStatus: WagerTransactionStatus;
  ctx: ExecutionContext;
  at: Date;
}

/**
 * Writes a settlement decision: transaction row, wallet balance, ledger entry
 * and outbox events — all through the same TransactionScope, hence the same
 * SQL transaction. Nothing is published here; the outbox publisher sends the
 * events only after this transaction commits.
 */
export class WagerDecisionRecorder {
  constructor(private readonly ids: IdGenerator) {}

  async record(scope: TransactionScope, d: DecisionToRecord): Promise<void> {
    const { tx, wallet, outcome } = d;

    // 1. transaction row first: the ledger trigger checks it is PROCESSED with the same amount.
    if (d.isNew) {
      await scope.transactions.insert(tx);
    } else {
      await scope.transactions.update(tx);
    }

    // 2. balance + ledger, only when the balance actually moved.
    if (outcome.type === "processed" && outcome.ledgerEntry) {
      await scope.wallets.update(wallet, d.expectedWalletVersion);
      await scope.ledger.append(outcome.ledgerEntry);
    }

    // 3. integration events, in the same transaction.
    const events: IntegrationEvent<unknown>[] = [];
    if (outcome.type === "processed") {
      events.push(WagerTransactionProcessed.from(tx, this.eventContext(d)));
      if (outcome.ledgerEntry) {
        events.push(WalletBalanceChanged.from(wallet, outcome.ledgerEntry, this.eventContext(d)));
      }
    } else if (outcome.type === "rejected") {
      events.push(WagerTransactionRejected.from(tx, this.eventContext(d)));
    } else if (d.previousStatus === WagerTransactionStatus.Pending) {
      // Re-evaluations that still find nothing only reschedule: no event spam.
      events.push(WagerTransactionPendingReference.from(tx, this.eventContext(d)));
    }
    if (events.length) {
      await scope.outbox.enqueue(events.map((e) => OutboxMessage.enqueue(e)));
    }

    // 4. a decided transaction may unblock others waiting for it.
    if (tx.isTerminal()) {
      await scope.transactions.wakeDependents(tx.providerId, tx.externalTransactionId, tx.walletId, d.at);
    }
  }

  private eventContext(d: DecisionToRecord) {
    return {
      eventId: this.ids.next(),
      correlationId: d.ctx.correlationId,
      causationId: d.ctx.causationId,
      occurredAt: d.at,
    };
  }
}
