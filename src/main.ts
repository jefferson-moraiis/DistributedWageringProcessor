import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app/app.module";
import { buildContainer } from "./app/container";
import { loadConfig } from "./config";
import { JsonLogger } from "./infrastructure/observability/logger";
import { configureHttpPipeline } from "./interface/http";

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = new JsonLogger({ service: "wagering-processor", instanceId: config.INSTANCE_ID }, config.LOG_LEVEL);
  const container = await buildContainer(config, logger);

  const app = await NestFactory.create(AppModule.register(container), { logger, bufferLogs: false });
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  configureHttpPipeline(app, logger, container.metrics, { apiReference: config.ENABLE_HTTP });

  if (config.ENABLE_HTTP) {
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
    stalledTransactionWorker: config.ENABLE_STALLED_TRANSACTION_WORKER,
    faultInjection: config.FAULT_INJECTION === "none" ? undefined : config.FAULT_INJECTION,
  });
}

bootstrap().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ level: "error", msg: "failed to start", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
