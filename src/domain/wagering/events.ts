import { LedgerDirection, WalletLedgerEntry } from "../ledger/wallet-ledger-entry";
import { EventContext, IntegrationEvent } from "../messaging/integration-event";
import { MoneyProps } from "../money/money";
import { Wallet } from "../wallet/wallet";
import { FailureCode } from "./failure-code";
import { WagerTransaction, WagerTransactionKind } from "./wager-transaction";

interface TransactionRef {
  transactionId: string | null;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
}

function transactionRef(tx: WagerTransaction): TransactionRef {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
  };
}

// ---------------------------------------------------------------------------

export interface WagerTransactionProcessedData extends TransactionRef {
  transactionId: string;
  referenceTransactionId: string | null;
  balanceAfter: MoneyProps;
  processedAt: string;
}

/** Any applied transaction, including LOSS (which does not move the balance). */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = "WagerTransactionProcessed";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    if (!tx.processedAt || !tx.observedBalance) {
      throw new Error(`transaction ${tx.id} is not processed`);
    }
    return new WagerTransactionProcessed({
      ...ctx,
      aggregateId: tx.id,
      data: {
        ...transactionRef(tx),
        transactionId: tx.id,
        referenceTransactionId: tx.referenceTransactionId ?? null,
        balanceAfter: tx.observedBalance.toJSON(),
        processedAt: tx.processedAt.toISOString(),
      },
    });
  }
}

// ---------------------------------------------------------------------------

export interface WagerTransactionRejectedData extends TransactionRef {
  failureCode: FailureCode;
  observedBalance: MoneyProps | null;
  rejectedAt: string;
}

export interface UnpersistedRejection {
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
}

/** Business rejection. `transactionId` is null when nothing could be persisted (unknown wallet). */
export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = "WagerTransactionRejected";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    if (!tx.failureCode) {
      throw new Error(`transaction ${tx.id} is not rejected`);
    }
    return new WagerTransactionRejected({
      ...ctx,
      aggregateId: tx.id,
      data: {
        ...transactionRef(tx),
        failureCode: tx.failureCode,
        observedBalance: tx.observedBalance?.toJSON() ?? null,
        rejectedAt: tx.updatedAt.toISOString(),
      },
    });
  }

  static unpersisted(rejection: UnpersistedRejection, ctx: EventContext): WagerTransactionRejected {
    return new WagerTransactionRejected({
      ...ctx,
      aggregateId: `${rejection.providerId}:${rejection.externalTransactionId}`,
      data: { ...rejection, transactionId: null, observedBalance: null, rejectedAt: ctx.occurredAt.toISOString() },
    });
  }
}

// ---------------------------------------------------------------------------

export interface WagerTransactionPendingReferenceData extends TransactionRef {
  transactionId: string;
  referenceExternalTransactionId: string;
  attempts: number;
  nextAttemptAt: string;
}

/** The referenced transaction has not arrived yet; the worker will retry. */
export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = "WagerTransactionPendingReference";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    if (!tx.referenceExternalTransactionId || !tx.nextReferenceAttemptAt) {
      throw new Error(`transaction ${tx.id} is not waiting for a reference`);
    }
    return new WagerTransactionPendingReference({
      ...ctx,
      aggregateId: tx.id,
      data: {
        ...transactionRef(tx),
        transactionId: tx.id,
        referenceExternalTransactionId: tx.referenceExternalTransactionId,
        attempts: tx.referenceAttempts,
        nextAttemptAt: tx.nextReferenceAttemptAt.toISOString(),
      },
    });
  }
}

// ---------------------------------------------------------------------------

export interface WagerTransactionFailedData extends TransactionRef {
  transactionId: string;
  failureCode: FailureCode;
  failedAt: string;
}

/** Permanent infrastructure failure, recorded for audit. */
export class WagerTransactionFailed extends IntegrationEvent<WagerTransactionFailedData> {
  readonly eventType = "WagerTransactionFailed";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionFailed {
    if (!tx.failureCode) {
      throw new Error(`transaction ${tx.id} is not failed`);
    }
    return new WagerTransactionFailed({
      ...ctx,
      aggregateId: tx.id,
      data: {
        ...transactionRef(tx),
        transactionId: tx.id,
        failureCode: tx.failureCode,
        failedAt: tx.updatedAt.toISOString(),
      },
    });
  }
}

// ---------------------------------------------------------------------------

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

/** Emitted only when the balance actually changes (one per ledger entry). */
export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;

  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    if (entry.walletId !== wallet.id) {
      throw new Error("ledger entry does not belong to wallet");
    }
    return new WalletBalanceChanged({
      ...ctx,
      aggregateId: wallet.id,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: entry.walletVersion,
      },
    });
  }
}
