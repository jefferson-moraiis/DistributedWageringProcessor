import { EntitySchema } from "typeorm";

/*
 * Persistence models. They are plain records mapped with EntitySchema, so the
 * domain classes carry no ORM decorators and no ORM types. Monetary columns
 * are `numeric(20,2)`; node-postgres returns them as strings, which are parsed
 * straight into Money (never through `number`).
 */

export interface WalletRecord {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WagerTransactionRecord {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  amount: string;
  currency: string;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  status: string;
  failureCode: string | null;
  observedBalance: string | null;
  observedBalanceCurrency: string | null;
  referenceAttempts: number;
  nextReferenceAttemptAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  processedAt: Date | null;
  requestId: string | null;
}

export interface LedgerEntryRecord {
  id: string;
  walletId: string;
  transactionId: string;
  direction: string;
  amount: string;
  currency: string;
  balanceBefore: string;
  balanceAfter: string;
  walletVersion: number;
  createdAt: Date;
}

export interface InboxMessageRecord {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt: Date | null;
}

export interface OutboxMessageRecord {
  id: string;
  seq?: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date;
  publishedAt: Date | null;
  lockedBy: string | null;
  lockedUntil: Date | null;
  lastError: string | null;
}

const money = { type: "numeric", precision: 20, scale: 2 } as const;
const tstz = { type: "timestamptz" } as const;

export const WalletSchema = new EntitySchema<WalletRecord>({
  name: "Wallet",
  tableName: "wallets",
  columns: {
    id: { type: "uuid", primary: true },
    playerId: { name: "player_id", type: "uuid" },
    currency: { type: "char", length: 3 },
    balance: { ...money },
    version: { type: "integer" },
    createdAt: { name: "created_at", ...tstz },
    updatedAt: { name: "updated_at", ...tstz },
  },
});

export const WagerTransactionSchema = new EntitySchema<WagerTransactionRecord>({
  name: "WagerTransaction",
  tableName: "wager_transactions",
  columns: {
    id: { type: "uuid", primary: true },
    providerId: { name: "provider_id", type: "varchar", length: 64 },
    externalTransactionId: { name: "external_transaction_id", type: "varchar", length: 128 },
    idempotencyKey: { name: "idempotency_key", type: "varchar", length: 255 },
    payloadHash: { name: "payload_hash", type: "char", length: 64 },
    walletId: { name: "wallet_id", type: "uuid" },
    playerId: { name: "player_id", type: "uuid" },
    roundId: { name: "round_id", type: "varchar", length: 128 },
    gameId: { name: "game_id", type: "varchar", length: 128 },
    kind: { type: "varchar", length: 16 },
    amount: { ...money },
    currency: { type: "char", length: 3 },
    referenceExternalTransactionId: {
      name: "reference_external_transaction_id",
      type: "varchar",
      length: 128,
      nullable: true,
    },
    referenceTransactionId: { name: "reference_transaction_id", type: "uuid", nullable: true },
    status: { type: "varchar", length: 20 },
    failureCode: { name: "failure_code", type: "varchar", length: 64, nullable: true },
    observedBalance: { name: "observed_balance", ...money, nullable: true },
    observedBalanceCurrency: { name: "observed_balance_currency", type: "char", length: 3, nullable: true },
    referenceAttempts: { name: "reference_attempts", type: "integer" },
    nextReferenceAttemptAt: { name: "next_reference_attempt_at", ...tstz, nullable: true },
    createdAt: { name: "created_at", ...tstz },
    updatedAt: { name: "updated_at", ...tstz },
    processedAt: { name: "processed_at", ...tstz, nullable: true },
    requestId: { name: "request_id", type: "varchar", length: 128, nullable: true },
  },
});

export const LedgerEntrySchema = new EntitySchema<LedgerEntryRecord>({
  name: "WalletLedgerEntry",
  tableName: "wallet_ledger_entries",
  columns: {
    id: { type: "uuid", primary: true },
    walletId: { name: "wallet_id", type: "uuid" },
    transactionId: { name: "transaction_id", type: "uuid" },
    direction: { type: "varchar", length: 6 },
    amount: { ...money },
    currency: { type: "char", length: 3 },
    balanceBefore: { name: "balance_before", ...money },
    balanceAfter: { name: "balance_after", ...money },
    walletVersion: { name: "wallet_version", type: "integer" },
    createdAt: { name: "created_at", ...tstz },
  },
});

export const InboxMessageSchema = new EntitySchema<InboxMessageRecord>({
  name: "InboxMessage",
  tableName: "inbox_messages",
  columns: {
    consumerName: { name: "consumer_name", type: "varchar", length: 128, primary: true },
    messageId: { name: "message_id", type: "varchar", length: 256, primary: true },
    payloadHash: { name: "payload_hash", type: "char", length: 64 },
    receivedAt: { name: "received_at", ...tstz },
    processedAt: { name: "processed_at", ...tstz, nullable: true },
  },
});

export const OutboxMessageSchema = new EntitySchema<OutboxMessageRecord>({
  name: "OutboxMessage",
  tableName: "outbox_messages",
  columns: {
    id: { type: "uuid", primary: true },
    seq: { type: "bigint", insert: false, update: false, nullable: true },
    aggregateId: { name: "aggregate_id", type: "varchar", length: 256 },
    eventType: { name: "event_type", type: "varchar", length: 128 },
    payload: { type: "jsonb" },
    occurredAt: { name: "occurred_at", ...tstz },
    attempts: { type: "integer" },
    nextAttemptAt: { name: "next_attempt_at", ...tstz },
    publishedAt: { name: "published_at", ...tstz, nullable: true },
    lockedBy: { name: "locked_by", type: "varchar", length: 128, nullable: true },
    lockedUntil: { name: "locked_until", ...tstz, nullable: true },
    lastError: { name: "last_error", type: "varchar", length: 1024, nullable: true },
  },
});

export interface UnknownWalletRejectionRecord {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  kind: string;
  failureCode: string;
  requestId: string | null;
  createdAt: Date;
}

export const UnknownWalletRejectionSchema = new EntitySchema<UnknownWalletRejectionRecord>({
  name: "UnknownWalletRejection",
  tableName: "unknown_wallet_rejections",
  columns: {
    id: { type: "uuid", primary: true },
    providerId: { name: "provider_id", type: "varchar", length: 64 },
    externalTransactionId: { name: "external_transaction_id", type: "varchar", length: 128 },
    idempotencyKey: { name: "idempotency_key", type: "varchar", length: 255 },
    payloadHash: { name: "payload_hash", type: "char", length: 64 },
    walletId: { name: "wallet_id", type: "uuid" },
    playerId: { name: "player_id", type: "uuid" },
    kind: { type: "varchar", length: 16 },
    failureCode: { name: "failure_code", type: "varchar", length: 64 },
    requestId: { name: "request_id", type: "varchar", length: 128, nullable: true },
    createdAt: { name: "created_at", ...tstz },
  },
});

export const ENTITY_SCHEMAS = [
  UnknownWalletRejectionSchema,
  WalletSchema,
  WagerTransactionSchema,
  LedgerEntrySchema,
  InboxMessageSchema,
  OutboxMessageSchema,
];
