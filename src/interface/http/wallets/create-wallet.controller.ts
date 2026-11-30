import { Body, Controller, HttpCode, Inject, Post } from "@nestjs/common";
import { Permission } from "../../../application/auth/principal";
import type { Principal } from "../../../application/auth/principal";
import type { AuthorizedCreateWallet } from "../../../application/wallets/authorized-wallets";
import { TOKENS } from "../../../app/tokens";
import { createWalletContract } from "../../contracts/wallet.contract";
import { parse, parseMoney } from "../../contracts/validation";
import { CurrentPrincipal, RequireAnyPermission } from "../auth/access-rule";
import { Ids } from "../common/request-context";
import type { RequestIds } from "../common/request-context";
import { walletView } from "./wallet.presenter";

@Controller("wallets")
export class CreateWalletController {
  constructor(@Inject(TOKENS.createWallet) private readonly createWallet: AuthorizedCreateWallet) {}

  @Post()
  @HttpCode(201)
  @RequireAnyPermission(Permission.CreateWallets)
  async create(@Body() body: unknown, @Ids() ids: RequestIds, @CurrentPrincipal() principal: Principal) {
    const input = parse(createWalletContract, body);
    const wallet = await this.createWallet.execute(principal, {
      playerId: input.playerId,
      initialBalance: parseMoney(input.initialBalance, "initialBalance"),
      requestId: ids.requestId,
      correlationId: ids.correlationId,
    });
    return walletView(wallet);
  }
}
