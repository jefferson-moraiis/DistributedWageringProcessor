import { Controller, HttpCode, Inject, Param, Post, UseGuards } from "@nestjs/common";
import type { ReconcileWallet } from "../../../application/wallets/reconcile-wallet";
import { TOKENS } from "../../../app/tokens";
import { parse, uuidParam } from "../../contracts/validation";
import { ProviderAuthGuard } from "../auth/provider-auth.guard";

@Controller("wallets")
@UseGuards(ProviderAuthGuard)
export class ReconcileWalletController {
  constructor(@Inject(TOKENS.reconcileWallet) private readonly reconcileWallet: ReconcileWallet) {}

  @Post(":walletId/reconciliation")
  @HttpCode(200)
  async reconcile(@Param("walletId") walletId: string) {
    return this.reconcileWallet.execute(parse(uuidParam, walletId, "walletId"));
  }
}
