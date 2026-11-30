import { Body, Controller, Headers, Inject, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import { Permission } from "../../../application/auth/principal";
import type { Principal } from "../../../application/auth/principal";
import type { AuthorizedSubmitWagerTransaction } from "../../../application/wagering/authorized-wagering";
import { TOKENS } from "../../../app/tokens";
import { LogContext } from "../../../infrastructure/observability/logger";
import { parseWagerCommand } from "../../contracts/wager.contract";
import { CurrentPrincipal, RequireAnyPermission } from "../auth/access-rule";
import { Ids } from "../common/request-context";
import type { RequestIds } from "../common/request-context";
import { statusForWagerResult, submissionView } from "./wager-transaction.presenter";

@Controller("wagering/transactions")
export class SubmitWagerTransactionController {
  constructor(@Inject(TOKENS.submitWager) private readonly submitWager: AuthorizedSubmitWagerTransaction) {}

  @Post()
  @RequireAnyPermission(Permission.SubmitWagers)
  async submit(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Ids() ids: RequestIds,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const command = parseWagerCommand(body, idempotencyKey);
    LogContext.assign({ walletId: command.walletId, providerId: command.providerId });
    const { result } = await this.submitWager.execute(principal, command, {
      source: "http",
      requestId: ids.requestId,
      correlationId: ids.correlationId,
      causationId: ids.requestId,
    });
    LogContext.assign({ transactionId: result.transactionId });
    res.status(statusForWagerResult(result));
    if (result.idempotentReplay) res.setHeader("Idempotent-Replayed", "true");
    return submissionView(result);
  }
}
