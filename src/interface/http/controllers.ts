import { GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { TOKENS } from "../../app/tokens";
import type { Container } from "../../app/container";
import { LogContext } from "../../infrastructure/observability/logger";
import { createWalletContract, parse, parseMoney, parseWagerCommand, uuidParam } from "../contracts";
import { ledgerEntryView, transactionView, walletView } from "../presenters";
import { ProviderAuthGuard } from "./auth";
import { statusForWagerResult } from "./error-mapping";

type CorrelatedRequest = Request & { correlationId?: string };
const correlationOf = (req: CorrelatedRequest) => req.correlationId ?? Bun.randomUUIDv7();

const ledgerQuery = z.object({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller("wallets")
@UseGuards(ProviderAuthGuard)
export class WalletsController {
  constructor(@Inject(TOKENS.container) private readonly c: Container) {}

  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown, @Req() req: CorrelatedRequest) {
    const input = parse(createWalletContract, body);
    const wallet = await this.c.app.createWallet.execute({
      playerId: input.playerId,
      initialBalance: parseMoney(input.initialBalance, "initialBalance"),
      correlationId: correlationOf(req),
    });
    return walletView(wallet);
  }

  @Get(":walletId")
  async get(@Param("walletId") walletId: string) {
    return walletView(await this.c.app.queries.wallet(parse(uuidParam, walletId, "walletId")));
  }

  @Get(":walletId/ledger")
  async ledger(@Param("walletId") walletId: string, @Query() query: unknown) {
    const q = parse(ledgerQuery, query, "query");
    const page = await this.c.app.queries.ledger(parse(uuidParam, walletId, "walletId"), q.cursor, q.limit);
    return { items: page.items.map(ledgerEntryView), nextCursor: page.nextCursor };
  }

  @Post(":walletId/reconciliation")
  @HttpCode(200)
  async reconcile(@Param("walletId") walletId: string) {
    return this.c.app.reconcileWallet.execute(parse(uuidParam, walletId, "walletId"));
  }
}

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(@Inject(TOKENS.container) private readonly c: Container) {}

  @Post("wagering/transactions")
  async submit(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() req: CorrelatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const command = parseWagerCommand(body, idempotencyKey);
    LogContext.assign({ walletId: command.walletId, providerId: command.providerId });
    const { result } = await this.c.app.submitWager.execute(command, {
      source: "http",
      correlationId: correlationOf(req),
      causationId: req.correlationId,
    });
    LogContext.assign({ transactionId: result.transactionId });
    res.status(statusForWagerResult(result));
    if (result.idempotentReplay) res.setHeader("Idempotent-Replayed", "true");
    return {
      transactionId: result.transactionId,
      status: result.status,
      balance: result.balance,
      idempotentReplay: result.idempotentReplay,
      ...(result.failureCode ? { failureCode: result.failureCode } : {}),
    };
  }

  @Get("wagering/transactions/:transactionId")
  async byId(@Param("transactionId") transactionId: string) {
    return transactionView(await this.c.app.queries.transaction(parse(uuidParam, transactionId, "transactionId")));
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  async byExternalId(@Param("providerId") providerId: string, @Param("externalTransactionId") externalTransactionId: string) {
    return transactionView(await this.c.app.queries.transactionByExternalId(providerId, externalTransactionId));
  }
}

async function withTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return Promise.race([fn(), Bun.sleep(ms).then(() => Promise.reject(new Error(`timed out after ${ms}ms`)))]);
}

/** Unauthenticated by design (README §2). */
@Controller()
export class OpsController {
  constructor(@Inject(TOKENS.container) private readonly c: Container) {}

  @Get("health/live")
  live() {
    return { status: "ok", instanceId: this.c.config.INSTANCE_ID };
  }

  @Get("health/ready")
  async ready(@Res({ passthrough: true }) res: Response) {
    const check = async (fn: () => Promise<unknown>) => {
      const started = performance.now();
      try {
        await withTimeout(2_000, fn);
        return { status: "up", latencyMs: Math.round(performance.now() - started) };
      } catch (error) {
        return { status: "down", error: error instanceof Error ? error.message : String(error) };
      }
    };
    const [postgres, sqs] = await Promise.all([
      check(() => this.c.dataSource.query("SELECT 1")),
      check(() =>
        this.c.sqs.send(new GetQueueAttributesCommand({ QueueUrl: this.c.queues.wager, AttributeNames: ["QueueArn"] })),
      ),
    ]);
    const ok = postgres.status === "up" && sqs.status === "up";
    res.status(ok ? 200 : 503);
    return { status: ok ? "ready" : "not_ready", checks: { postgres, sqs } };
  }

  @Get("metrics")
  async metrics(@Res() res: Response) {
    res.setHeader("Content-Type", this.c.metrics.registry.contentType);
    res.send(await this.c.metrics.registry.metrics());
  }
}
