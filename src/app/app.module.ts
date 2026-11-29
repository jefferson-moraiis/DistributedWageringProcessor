import {
  BeforeApplicationShutdown,
  DynamicModule,
  Inject,
  Injectable,
  Module,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from "@nestjs/common";
import { PROVIDER_IDENTITY, ProviderAuthGuard, UnauthenticatedProviderIdentity } from "../interface/http/auth";
import { OpsController, WageringController, WalletsController } from "../interface/http/controllers";
import type { Container } from "./container";
import { TOKENS } from "./tokens";

/**
 * Starts the background workers once Nest is up and stops them, in order,
 * on SIGTERM: stop pulling work first (consumer, workers), then close the
 * database pool after the HTTP server has drained.
 */
@Injectable()
class WorkerLifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  constructor(@Inject(TOKENS.container) private readonly c: Container) {}

  onApplicationBootstrap(): void {
    this.c.consumer?.start();
    this.c.outboxWorker?.start();
    this.c.pendingReferenceWorker?.start();
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.c.logger.info("shutting down", { signal });
    await Promise.all([this.c.consumer?.stop(), this.c.pendingReferenceWorker?.stop()]);
    await this.c.outboxWorker?.stop();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.c.dataSource.isInitialized) await this.c.dataSource.destroy();
    this.c.sqs.destroy();
    this.c.logger.info("shutdown complete");
  }
}

@Module({})
export class AppModule {
  static register(container: Container): DynamicModule {
    return {
      module: AppModule,
      controllers: container.config.ENABLE_HTTP ? [WalletsController, WageringController, OpsController] : [OpsController],
      providers: [
        { provide: TOKENS.container, useValue: container },
        { provide: PROVIDER_IDENTITY, useClass: UnauthenticatedProviderIdentity },
        ProviderAuthGuard,
        WorkerLifecycle,
      ],
    };
  }
}
