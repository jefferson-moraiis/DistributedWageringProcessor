import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { z } from "zod";
import { Permission } from "../../../application/auth/principal";
import type { Principal } from "../../../application/auth/principal";
import type { AuthorizedTransactionQueries } from "../../../application/wagering/authorized-wagering";
import { TOKENS } from "../../../app/tokens";
import { parse, token, uuidParam } from "../../contracts/validation";
import { externalTransactionIdContract, providerIdContract } from "../../contracts/wager.contract";
import { CurrentPrincipal, RequireAnyPermission } from "../auth/access-rule";
import { transactionView } from "./wager-transaction.presenter";

const byRequestQuery = z.object({ requestId: token(128) });

@Controller()
@RequireAnyPermission(Permission.ReadOwnWagers, Permission.AuditWagers)
export class WagerTransactionQueriesController {
  constructor(@Inject(TOKENS.transactionQueries) private readonly queries: AuthorizedTransactionQueries) {}

  @Get("wagering/transactions")
  async byRequestId(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const { requestId } = parse(byRequestQuery, query, "query");
    const items = await this.queries.transactionsByRequestId(principal, requestId);
    return { items: items.map(transactionView) };
  }

  @Get("wagering/transactions/:transactionId")
  async byId(@Param("transactionId") transactionId: string, @CurrentPrincipal() principal: Principal) {
    return transactionView(await this.queries.transaction(principal, parse(uuidParam, transactionId, "transactionId")));
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  async byExternalId(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return transactionView(
      await this.queries.transactionByExternalId(
        principal,
        parse(providerIdContract, providerId, "providerId"),
        parse(externalTransactionIdContract, externalTransactionId, "externalTransactionId"),
      ),
    );
  }
}
