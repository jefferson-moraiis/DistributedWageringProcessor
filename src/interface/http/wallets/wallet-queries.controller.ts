import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { Permission } from "../../../application/auth/principal";
import type { Principal } from "../../../application/auth/principal";
import type { AuthorizedWalletQueries } from "../../../application/wallets/authorized-wallets";
import { TOKENS } from "../../../app/tokens";
import { parse, uuidParam } from "../../contracts/validation";
import { ledgerQueryContract } from "../../contracts/wallet.contract";
import { CurrentPrincipal, RequireAnyPermission } from "../auth/access-rule";
import { ledgerEntryView, walletView } from "./wallet.presenter";

@Controller("wallets")
export class WalletQueriesController {
  constructor(@Inject(TOKENS.walletQueries) private readonly queries: AuthorizedWalletQueries) {}

  @Get(":walletId")
  @RequireAnyPermission(Permission.ReadWallets)
  async get(@Param("walletId") walletId: string, @CurrentPrincipal() principal: Principal) {
    return walletView(await this.queries.wallet(principal, parse(uuidParam, walletId, "walletId")));
  }

  @Get(":walletId/ledger")
  @RequireAnyPermission(Permission.ReadWallets)
  async ledger(@Param("walletId") walletId: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const q = parse(ledgerQueryContract, query, "query");
    const page = await this.queries.ledger(principal, parse(uuidParam, walletId, "walletId"), q.cursor, q.limit);
    return { items: page.items.map(ledgerEntryView), nextCursor: page.nextCursor };
  }
}
