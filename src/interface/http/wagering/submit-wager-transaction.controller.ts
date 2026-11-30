import { Body, Controller, Headers, Inject, Post, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import type { SubmitWagerTransaction } from "../../../application/wagering/submit-wager-transaction";
import { TOKENS } from "../../../app/tokens";
import { LogContext } from "../../../infrastructure/observability/logger";
import { parseWagerCommand } from "../../contracts/wager.contract";
import { ProviderAuthGuard } from "../auth/provider-auth.guard";
import { Ids } from "../common/request-context";
import type { RequestIds } from "../common/request-context";
import { statusForWagerResult, submissionView } from "./wager-transaction.presenter";

@Controller("wagering/transactions")
@UseGuards(ProviderAuthGuard)
export class SubmitWagerTransactionController {
  constructor(@Inject(TOKENS.submitWager) private readonly submitWager: SubmitWagerTransaction) {}

  @Post()
  async submit(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Ids() ids: RequestIds,
    @Res({ passthrough: true }) res: Response,
  ) {
    const command = parseWagerCommand(body, idempotencyKey);
    LogContext.assign({ walletId: command.walletId, providerId: command.providerId });
    const { result } = await this.submitWager.execute(command, {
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
