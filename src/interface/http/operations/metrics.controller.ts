import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { Permission } from "../../../application/auth/principal";
import { TOKENS } from "../../../app/tokens";
import { RequireAnyPermission } from "../auth/access-rule";

/** What the controller needs from a metrics backend: a scrape body and its content type. */
export interface MetricsRegistry {
  readonly contentType: string;
  metrics(): Promise<string>;
}

/** Prometheus scrape endpoint (metrics:read). */
@Controller("metrics")
@RequireAnyPermission(Permission.ReadMetrics)
export class MetricsController {
  constructor(@Inject(TOKENS.metricsRegistry) private readonly registry: MetricsRegistry) {}

  @Get()
  async scrape(@Res() res: Response) {
    res.setHeader("Content-Type", this.registry.contentType);
    res.send(await this.registry.metrics());
  }
}
