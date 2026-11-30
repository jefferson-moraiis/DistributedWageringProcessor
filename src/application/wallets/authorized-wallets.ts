import { Wallet } from "../../domain/wallet/wallet";
import { requirePermission } from "../auth/access-policy";
import { Permission, Principal } from "../auth/principal";
import { LedgerPage, WalletQueries } from "../queries";
import { CreateWallet, CreateWalletCommand } from "./create-wallet";
import { ReconcileWallet, ReconciliationReport } from "./reconcile-wallet";

export interface AuthorizedCreateWallet {
  execute(principal: Principal, cmd: CreateWalletCommand): Promise<Wallet>;
}

export interface AuthorizedReconcileWallet {
  execute(principal: Principal, walletId: string): Promise<ReconciliationReport>;
}

export interface AuthorizedWalletQueries {
  wallet(principal: Principal, walletId: string): Promise<Wallet>;
  ledger(principal: Principal, walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage>;
}

export class AuthorizingCreateWallet implements AuthorizedCreateWallet {
  constructor(private readonly inner: CreateWallet) {}

  async execute(principal: Principal, cmd: CreateWalletCommand): Promise<Wallet> {
    requirePermission(principal, Permission.CreateWallets);
    if (cmd.initialBalance.isPositive()) requirePermission(principal, Permission.FundOpeningBalance);
    return this.inner.execute(cmd);
  }
}

export class AuthorizingReconcileWallet implements AuthorizedReconcileWallet {
  constructor(private readonly inner: ReconcileWallet) {}

  async execute(principal: Principal, walletId: string): Promise<ReconciliationReport> {
    requirePermission(principal, Permission.ReconcileWallets);
    return this.inner.execute(walletId);
  }
}

export class AuthorizingWalletQueries implements AuthorizedWalletQueries {
  constructor(private readonly inner: WalletQueries) {}

  async wallet(principal: Principal, walletId: string): Promise<Wallet> {
    requirePermission(principal, Permission.ReadWallets);
    return this.inner.wallet(walletId);
  }

  async ledger(principal: Principal, walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage> {
    requirePermission(principal, Permission.ReadWallets);
    return this.inner.ledger(walletId, cursor, limit);
  }
}
