import { Controller, Get, Inject, Param, Query, UseGuards } from "@nestjs/common";
import { z } from "zod";
import type { TransactionQueries } from "../../../application/queries";
import { TOKENS } from "../../../app/tokens";
import { parse, token, uuidParam } from "../../contracts/validation";
import { externalTransactionIdContract, providerIdContract } from "../../contracts/wager.contract";
import { ProviderAuthGuard } from "../auth/provider-auth.guard";
import { transactionView } from "./wager-transaction.presenter";

const byRequestQuery = z.object({ requestId: token(128) });

@Controller()
@UseGuards(ProviderAuthGuard)
export class WagerTransactionQueriesController {
  constructor(@Inject(TOKENS.transactionQueries) private readonly queries: TransactionQueries) {}

  /** Troubleshooting: what did request X create, and in which status is it now? */
  @Get("wagering/transactions")
  async byRequestId(@Query() query: unknown) {
    const { requestId } = parse(byRequestQuery, query, "query");
    const items = await this.queries.transactionsByRequestId(requestId);
    return { items: items.map(transactionView) };
  }

  @Get("wagering/transactions/:transactionId")
  async byId(@Param("transactionId") transactionId: string) {
    return transactionView(await this.queries.transaction(parse(uuidParam, transactionId, "transactionId")));
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  async byExternalId(@Param("providerId") providerId: string, @Param("externalTransactionId") externalTransactionId: string) {
    // Same limits as the POST body (A4-F07): a malformed id is a 400, not a lookup.
    return transactionView(
      await this.queries.transactionByExternalId(
        parse(providerIdContract, providerId, "providerId"),
        parse(externalTransactionIdContract, externalTransactionId, "externalTransactionId"),
      ),
    );
  }
}
