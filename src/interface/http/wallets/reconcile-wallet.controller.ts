import { Controller, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { Permission } from "../../../application/auth/principal";
import type { Principal } from "../../../application/auth/principal";
import type { AuthorizedReconcileWallet } from "../../../application/wallets/authorized-wallets";
import { TOKENS } from "../../../app/tokens";
import { parse, uuidParam } from "../../contracts/validation";
import { CurrentPrincipal, RequireAnyPermission } from "../auth/access-rule";

@Controller("wallets")
export class ReconcileWalletController {
  constructor(@Inject(TOKENS.reconcileWallet) private readonly reconcileWallet: AuthorizedReconcileWallet) {}

  @Post(":walletId/reconciliation")
  @HttpCode(200)
  @RequireAnyPermission(Permission.ReconcileWallets)
  async reconcile(@Param("walletId") walletId: string, @CurrentPrincipal() principal: Principal) {
    return this.reconcileWallet.execute(principal, parse(uuidParam, walletId, "walletId"));
  }
}
