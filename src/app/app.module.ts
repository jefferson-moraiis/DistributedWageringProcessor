import {
  BeforeApplicationShutdown,
  DynamicModule,
  Inject,
  Injectable,
  Module,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from "@nestjs/common";
import { PROVIDER_IDENTITY, ProviderAuthGuard, UnauthenticatedProviderIdentity } from "../interface/http/auth/provider-auth.guard";
import { BUSINESS_CONTROLLERS, OPERATIONS_CONTROLLERS } from "../interface/http";
import type { Container } from "./container";
import type { ServiceLifecycle } from "./service-lifecycle";
import { TOKENS } from "./tokens";

/** Bridges Nest's lifecycle hooks to the ServiceLifecycle (start workers, staged stop, close resources). */
@Injectable()
class LifecycleHooks implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  constructor(@Inject(TOKENS.lifecycle) private readonly lifecycle: ServiceLifecycle) {}

  onApplicationBootstrap(): void {
    this.lifecycle.start();
  }

  beforeApplicationShutdown(signal?: string): Promise<void> {
    return this.lifecycle.stop(signal);
  }

  onApplicationShutdown(): Promise<void> {
    return this.lifecycle.close();
  }
}

/**
 * Composition root for Nest: every controller receives exactly the port it
 * needs, bound here from the container.
 */
@Module({})
export class AppModule {
  static register(container: Container): DynamicModule {
    const { app } = container;
    return {
      module: AppModule,
      controllers: container.config.ENABLE_HTTP ? [...BUSINESS_CONTROLLERS, ...OPERATIONS_CONTROLLERS] : OPERATIONS_CONTROLLERS,
      providers: [
        { provide: TOKENS.createWallet, useValue: app.createWallet },
        { provide: TOKENS.reconcileWallet, useValue: app.reconcileWallet },
        { provide: TOKENS.walletQueries, useValue: app.queries },
        { provide: TOKENS.submitWager, useValue: app.submitWager },
        { provide: TOKENS.transactionQueries, useValue: app.queries },
        { provide: TOKENS.readiness, useValue: container.readiness },
        { provide: TOKENS.metricsRegistry, useValue: container.metrics.registry },
        { provide: TOKENS.instanceId, useValue: container.config.INSTANCE_ID },
        { provide: TOKENS.lifecycle, useValue: container.lifecycle },
        { provide: PROVIDER_IDENTITY, useClass: UnauthenticatedProviderIdentity },
        ProviderAuthGuard,
        LifecycleHooks,
      ],
    };
  }
}
