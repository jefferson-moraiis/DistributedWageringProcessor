import { Body, Controller, HttpCode, Inject, Post, UseGuards } from "@nestjs/common";
import type { CreateWallet } from "../../../application/wallets/create-wallet";
import { TOKENS } from "../../../app/tokens";
import { createWalletContract } from "../../contracts/wallet.contract";
import { parse, parseMoney } from "../../contracts/validation";
import { ProviderAuthGuard } from "../auth/provider-auth.guard";
import { Ids } from "../common/request-context";
import type { RequestIds } from "../common/request-context";
import { walletView } from "./wallet.presenter";

@Controller("wallets")
@UseGuards(ProviderAuthGuard)
export class CreateWalletController {
  constructor(@Inject(TOKENS.createWallet) private readonly createWallet: CreateWallet) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown, @Ids() ids: RequestIds) {
    const input = parse(createWalletContract, body);
    const wallet = await this.createWallet.execute({
      playerId: input.playerId,
      initialBalance: parseMoney(input.initialBalance, "initialBalance"),
      requestId: ids.requestId,
      correlationId: ids.correlationId,
    });
    return walletView(wallet);
  }
}
