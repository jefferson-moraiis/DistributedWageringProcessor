import { WalletLedgerEntry } from "../domain/ledger/wallet-ledger-entry";
import { WagerTransaction } from "../domain/wagering/wager-transaction";
import { Wallet } from "../domain/wallet/wallet";
import { NotFoundError, ValidationError } from "./errors";
import { UnitOfWork } from "./ports";

export interface LedgerPage {
  items: WalletLedgerEntry[];
  /** Opaque and stable: entries are immutable and keyed by wallet version. */
  nextCursor: string | null;
}

const CURSOR_PREFIX = "v1:";

export function encodeLedgerCursor(walletVersion: number): string {
  return Buffer.from(`${CURSOR_PREFIX}${walletVersion}`, "utf8").toString("base64url");
}

export function decodeLedgerCursor(cursor: string): number {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const version = decoded.startsWith(CURSOR_PREFIX) ? Number(decoded.slice(CURSOR_PREFIX.length)) : NaN;
  if (!Number.isSafeInteger(version) || version < 0 || encodeLedgerCursor(version) !== cursor) {
    throw new ValidationError("invalid cursor", [{ path: "cursor", message: "not a cursor issued by this API" }]);
  }
  return version;
}

/** Reads a wallet's state and history (wallet endpoints). */
export interface WalletQueries {
  wallet(walletId: string): Promise<Wallet>;
  ledger(walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage>;
}

/** Reads wager transactions (transaction endpoints, troubleshooting by requestId). */
export interface TransactionQueries {
  transaction(transactionId: string): Promise<WagerTransaction>;
  transactionByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction>;
  /** Transactions created by one request (normally one; empty when it never reached intake). */
  transactionsByRequestId(requestId: string): Promise<WagerTransaction[]>;
}

/**
 * Read side. Plain reads; no locks. One class, two narrow interfaces: each
 * controller depends only on the reads it needs (interface segregation).
 */
export class WageringQueries implements WalletQueries, TransactionQueries {
  constructor(private readonly uow: UnitOfWork) {}

  async wallet(walletId: string): Promise<Wallet> {
    const wallet = await this.uow.read((s) => s.wallets.findById(walletId));
    if (!wallet) throw new NotFoundError("WALLET_NOT_FOUND", `wallet ${walletId} not found`);
    return wallet;
  }

  async ledger(walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage> {
    const after = cursor ? decodeLedgerCursor(cursor) : 0;
    return this.uow.read(async (s) => {
      const wallet = await s.wallets.findById(walletId);
      if (!wallet) throw new NotFoundError("WALLET_NOT_FOUND", `wallet ${walletId} not found`);
      const rows = await s.ledger.page(walletId, after, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? encodeLedgerCursor(last.walletVersion) : null };
    });
  }

  async transaction(transactionId: string): Promise<WagerTransaction> {
    const tx = await this.uow.read((s) => s.transactions.findById(transactionId));
    if (!tx) throw new NotFoundError("TRANSACTION_NOT_FOUND", `transaction ${transactionId} not found`);
    return tx;
  }

  async transactionByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction> {
    const tx = await this.uow.read((s) => s.transactions.findByExternalId(providerId, externalTransactionId));
    if (!tx) throw new NotFoundError("TRANSACTION_NOT_FOUND", `transaction ${providerId}/${externalTransactionId} not found`);
    return tx;
  }

  transactionsByRequestId(requestId: string): Promise<WagerTransaction[]> {
    return this.uow.read((s) => s.transactions.findByRequestId(requestId));
  }
}
