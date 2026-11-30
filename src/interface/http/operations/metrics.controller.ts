import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { TOKENS } from "../../../app/tokens";

/** What the controller needs from a metrics backend: a scrape body and its content type. */
export interface MetricsRegistry {
  readonly contentType: string;
  metrics(): Promise<string>;
}

/** Prometheus scrape endpoint. Unauthenticated, like health. */
@Controller("metrics")
export class MetricsController {
  constructor(@Inject(TOKENS.metricsRegistry) private readonly registry: MetricsRegistry) {}

  @Get()
  async scrape(@Res() res: Response) {
    res.setHeader("Content-Type", this.registry.contentType);
    res.send(await this.registry.metrics());
  }
}
