import { Controller, Get, Inject, Param, Query, UseGuards } from "@nestjs/common";
import type { WalletQueries } from "../../../application/queries";
import { TOKENS } from "../../../app/tokens";
import { parse, uuidParam } from "../../contracts/validation";
import { ledgerQueryContract } from "../../contracts/wallet.contract";
import { ProviderAuthGuard } from "../auth/provider-auth.guard";
import { ledgerEntryView, walletView } from "./wallet.presenter";

@Controller("wallets")
@UseGuards(ProviderAuthGuard)
export class WalletQueriesController {
  constructor(@Inject(TOKENS.walletQueries) private readonly queries: WalletQueries) {}

  @Get(":walletId")
  async get(@Param("walletId") walletId: string) {
    return walletView(await this.queries.wallet(parse(uuidParam, walletId, "walletId")));
  }

  @Get(":walletId/ledger")
  async ledger(@Param("walletId") walletId: string, @Query() query: unknown) {
    const q = parse(ledgerQueryContract, query, "query");
    const page = await this.queries.ledger(parse(uuidParam, walletId, "walletId"), q.cursor, q.limit);
    return { items: page.items.map(ledgerEntryView), nextCursor: page.nextCursor };
  }
}
