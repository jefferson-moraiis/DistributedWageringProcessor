import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { apiReference } from "@scalar/nestjs-api-reference";
import type { NextFunction, Request, Response } from "express";
import { AppModule } from "./app/app.module";
import { buildContainer } from "./app/container";
import { loadConfig } from "./config";
import { JsonLogger, LogContext } from "./infrastructure/observability/logger";
import { HttpErrorFilter } from "./interface/http/error-mapping";
import { openApiDocument } from "./interface/http/openapi";

const CORRELATION_HEADER = "x-correlation-id";
const VALID_CORRELATION = /^[\x21-\x7E]{1,128}$/;
/** Scalar's browser bundle, pinned (the default CDN URL floats to the latest release). */
const SCALAR_CDN = "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.78.1";
const QUIET_PATHS = ["/health", "/metrics", "/docs", "/openapi.json"];

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = new JsonLogger({ service: "wagering-processor", instanceId: config.INSTANCE_ID }, config.LOG_LEVEL);
  const container = await buildContainer(config, logger);

  const app = await NestFactory.create(AppModule.register(container), { logger, bufferLogs: false });
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  app.useGlobalFilters(new HttpErrorFilter(logger));

  // Correlation id + structured access log for every request.
  app.use((req: Request & { correlationId?: string }, res: Response, next: NextFunction) => {
    const incoming = req.header(CORRELATION_HEADER);
    const correlationId = incoming && VALID_CORRELATION.test(incoming) ? incoming : Bun.randomUUIDv7();
    req.correlationId = correlationId;
    res.setHeader("X-Correlation-Id", correlationId);
    const started = performance.now();
    LogContext.run({ correlationId }, () => {
      res.on("finish", () => {
        if (QUIET_PATHS.some((p) => req.path.startsWith(p))) return;
        logger.info("http request", {
          method: req.method,
          path: req.route?.path ?? req.path,
          status: res.statusCode,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
        });
      });
      next();
    });
  });

  if (config.ENABLE_HTTP) {
    // API reference: OpenAPI document + Scalar UI (unauthenticated, like health).
    app.use("/openapi.json", (_req: Request, res: Response) => res.json(openApiDocument));
    app.use("/docs", apiReference({ url: "/openapi.json", cdn: SCALAR_CDN, pageTitle: "Wagering Processor API" }));
    await app.listen(config.PORT, "0.0.0.0");
  } else {
    await app.init();
  }
  logger.info("service started", {
    port: config.ENABLE_HTTP ? config.PORT : undefined,
    http: config.ENABLE_HTTP,
    consumer: config.ENABLE_SQS_CONSUMER,
    outboxPublisher: config.ENABLE_OUTBOX_PUBLISHER,
    pendingReferenceWorker: config.ENABLE_PENDING_REFERENCE_WORKER,
    faultInjection: config.FAULT_INJECTION === "none" ? undefined : config.FAULT_INJECTION,
  });
}

bootstrap().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ level: "error", msg: "failed to start", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
