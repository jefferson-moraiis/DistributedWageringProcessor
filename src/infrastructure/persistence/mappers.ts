import { LedgerDirection, WalletLedgerEntry } from "../../domain/ledger/wallet-ledger-entry";
import { InboxMessage } from "../../domain/messaging/inbox-message";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { Money } from "../../domain/money/money";
import { FailureCode } from "../../domain/wagering/failure-code";
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from "../../domain/wagering/wager-transaction";
import { UnknownWalletRejection } from "../../domain/wagering/unknown-wallet-rejection";
import { ExternalWagerKind } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";
import {
  InboxMessageRecord,
  LedgerEntryRecord,
  OutboxMessageRecord,
  UnknownWalletRejectionRecord,
  WagerTransactionRecord,
  WalletRecord,
} from "./entities";

// Money crosses the persistence boundary only as decimal strings.

export const walletToRecord = (w: Wallet): WalletRecord => ({
  id: w.id,
  playerId: w.playerId,
  currency: w.currency,
  balance: w.balance.amount,
  version: w.version,
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

export const recordToWallet = (r: WalletRecord): Wallet =>
  Wallet.rehydrate({
    id: r.id,
    playerId: r.playerId,
    currency: r.currency,
    balance: Money.fromPersistence(r.balance, r.currency),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });

export const transactionToRecord = (t: WagerTransaction): WagerTransactionRecord => ({
  id: t.id,
  providerId: t.providerId,
  externalTransactionId: t.externalTransactionId,
  idempotencyKey: t.idempotencyKey,
  payloadHash: t.payloadHash,
  walletId: t.walletId,
  playerId: t.playerId,
  roundId: t.roundId,
  gameId: t.gameId,
  kind: t.kind,
  amount: t.money.amount,
  currency: t.money.currency,
  referenceExternalTransactionId: t.referenceExternalTransactionId ?? null,
  referenceTransactionId: t.referenceTransactionId ?? null,
  status: t.status,
  failureCode: t.failureCode ?? null,
  observedBalance: t.observedBalance?.amount ?? null,
  observedBalanceCurrency: t.observedBalance?.currency ?? null,
  referenceAttempts: t.referenceAttempts,
  nextReferenceAttemptAt: t.nextReferenceAttemptAt ?? null,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  processedAt: t.processedAt ?? null,
  requestId: t.requestId ?? null,
});

export const recordToTransaction = (r: WagerTransactionRecord): WagerTransaction =>
  WagerTransaction.rehydrate({
    id: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    idempotencyKey: r.idempotencyKey,
    payloadHash: r.payloadHash,
    walletId: r.walletId,
    playerId: r.playerId,
    roundId: r.roundId,
    gameId: r.gameId,
    kind: r.kind as WagerTransactionKind,
    money: Money.fromPersistence(r.amount, r.currency),
    referenceExternalTransactionId: r.referenceExternalTransactionId ?? undefined,
    createdAt: r.createdAt,
    status: r.status as WagerTransactionStatus,
    referenceTransactionId: r.referenceTransactionId ?? undefined,
    failureCode: (r.failureCode as FailureCode | null) ?? undefined,
    processedAt: r.processedAt ?? undefined,
    observedBalance:
      r.observedBalance !== null && r.observedBalanceCurrency !== null
        ? Money.fromPersistence(r.observedBalance, r.observedBalanceCurrency)
        : undefined,
    referenceAttempts: r.referenceAttempts,
    nextReferenceAttemptAt: r.nextReferenceAttemptAt ?? undefined,
    updatedAt: r.updatedAt,
    requestId: r.requestId ?? undefined,
  });

export const ledgerToRecord = (e: WalletLedgerEntry): LedgerEntryRecord => ({
  id: e.id,
  walletId: e.walletId,
  transactionId: e.transactionId,
  direction: e.direction,
  amount: e.money.amount,
  currency: e.money.currency,
  balanceBefore: e.balanceBefore.amount,
  balanceAfter: e.balanceAfter.amount,
  walletVersion: e.walletVersion,
  createdAt: e.createdAt,
});

export const recordToLedger = (r: LedgerEntryRecord): WalletLedgerEntry =>
  WalletLedgerEntry.rehydrate({
    id: r.id,
    walletId: r.walletId,
    transactionId: r.transactionId,
    direction: r.direction as LedgerDirection,
    money: Money.fromPersistence(r.amount, r.currency),
    balanceBefore: Money.fromPersistence(r.balanceBefore, r.currency),
    balanceAfter: Money.fromPersistence(r.balanceAfter, r.currency),
    walletVersion: r.walletVersion,
    createdAt: r.createdAt,
  });

export const inboxToRecord = (m: InboxMessage): InboxMessageRecord => ({
  consumerName: m.consumerName,
  messageId: m.messageId,
  payloadHash: m.payloadHash,
  receivedAt: m.receivedAt,
  processedAt: m.processedAt ?? null,
});

export const recordToInbox = (r: InboxMessageRecord): InboxMessage =>
  InboxMessage.rehydrate({
    consumerName: r.consumerName,
    messageId: r.messageId,
    payloadHash: r.payloadHash,
    receivedAt: r.receivedAt,
    processedAt: r.processedAt ?? undefined,
  });

export const outboxToRecord = (m: OutboxMessage): OutboxMessageRecord => ({
  id: m.id,
  aggregateId: m.aggregateId,
  eventType: m.eventType,
  payload: m.payload as Record<string, unknown>,
  occurredAt: m.occurredAt,
  attempts: m.attempts,
  nextAttemptAt: m.nextAttemptAt ?? m.occurredAt,
  publishedAt: m.publishedAt ?? null,
  lockedBy: null,
  lockedUntil: null,
  lastError: null,
});

export const recordToOutbox = (r: OutboxMessageRecord): OutboxMessage =>
  OutboxMessage.rehydrate({
    id: r.id,
    aggregateId: r.aggregateId,
    eventType: r.eventType,
    payload: r.payload,
    occurredAt: r.occurredAt,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt,
    publishedAt: r.publishedAt ?? undefined,
  });

export const rejectionToRecord = (r: UnknownWalletRejection): UnknownWalletRejectionRecord => {
  const s = r.toState();
  return {
    id: s.id,
    providerId: s.providerId,
    externalTransactionId: s.externalTransactionId,
    idempotencyKey: s.idempotencyKey,
    payloadHash: s.payloadHash,
    walletId: s.walletId,
    playerId: s.playerId,
    kind: s.kind,
    failureCode: r.failureCode,
    requestId: s.requestId ?? null,
    createdAt: s.createdAt,
  };
};

export const recordToRejection = (r: UnknownWalletRejectionRecord): UnknownWalletRejection =>
  UnknownWalletRejection.rehydrate({
    id: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    idempotencyKey: r.idempotencyKey,
    payloadHash: r.payloadHash,
    walletId: r.walletId,
    playerId: r.playerId,
    kind: r.kind as ExternalWagerKind,
    requestId: r.requestId ?? undefined,
    createdAt: r.createdAt,
  });
