import { WalletLedgerEntry } from "../../../domain/ledger/wallet-ledger-entry";
import { Wallet } from "../../../domain/wallet/wallet";

/** Domain -> JSON. Money leaves only as decimal strings. */
export const walletView = (w: Wallet) => ({
  id: w.id,
  playerId: w.playerId,
  balance: w.balance.toJSON(),
  version: w.version,
  createdAt: w.createdAt.toISOString(),
  updatedAt: w.updatedAt.toISOString(),
});

export const ledgerEntryView = (e: WalletLedgerEntry) => ({
  id: e.id,
  walletId: e.walletId,
  transactionId: e.transactionId,
  direction: e.direction,
  money: e.money.toJSON(),
  balanceBefore: e.balanceBefore.toJSON(),
  balanceAfter: e.balanceAfter.toJSON(),
  walletVersion: e.walletVersion,
  createdAt: e.createdAt.toISOString(),
});
