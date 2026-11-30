import { WalletLedgerEntry } from "../../domain/ledger/wallet-ledger-entry";
import { InboxMessage } from "../../domain/messaging/inbox-message";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { UnknownWalletRejection } from "../../domain/wagering/unknown-wallet-rejection";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  lockById(id: string): Promise<Wallet | undefined>;
  insert(wallet: Wallet): Promise<void>;
  update(wallet: Wallet, expectedVersion: number): Promise<void>;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<WagerTransaction | undefined>;
  lockById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(key: string): Promise<WagerTransaction | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  findByRequestId(requestId: string): Promise<WagerTransaction[]>;
  insert(tx: WagerTransaction): Promise<void>;
  update(tx: WagerTransaction): Promise<void>;
  isReversed(transactionId: string): Promise<boolean>;
  wakeDependents(providerId: string, externalTransactionId: string, walletId: string, at: Date): Promise<number>;
}

export interface UnknownWalletRejectionRepository {
  findByIdempotencyKey(key: string): Promise<UnknownWalletRejection | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<UnknownWalletRejection | undefined>;
  insertIfAbsent(rejection: UnknownWalletRejection): Promise<boolean>;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
  page(walletId: string, afterVersion: number, limit: number): Promise<WalletLedgerEntry[]>;
}

export interface InboxRepository {
  tryInsert(message: InboxMessage): Promise<boolean>;
  find(consumerName: string, messageId: string): Promise<InboxMessage | undefined>;
}

export interface OutboxRepository {
  enqueue(messages: OutboxMessage[]): Promise<void>;
}
