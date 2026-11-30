import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import type { ReadinessCheck } from "../../../application/health/readiness";
import { TOKENS } from "../../../app/tokens";
import { Public } from "../auth/access-rule";

/** Unauthenticated by design (README §2). Liveness never touches dependencies; readiness checks all of them. */
@Controller("health")
@Public()
export class HealthController {
  constructor(
    @Inject(TOKENS.readiness) private readonly readiness: ReadinessCheck,
    @Inject(TOKENS.instanceId) private readonly instanceId: string,
  ) {}

  @Get("live")
  live() {
    return { status: "ok", instanceId: this.instanceId };
  }

  @Get("ready")
  async ready(@Res({ passthrough: true }) res: Response) {
    const report = await this.readiness.run();
    res.status(report.ready ? 200 : 503);
    return { status: report.ready ? "ready" : "not_ready", checks: report.checks };
  }
}
