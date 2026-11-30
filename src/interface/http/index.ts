import type { INestApplication } from "@nestjs/common";
import type { AuthMetrics, Logger } from "../../application/ports";
import { accessLogMiddleware } from "./common/access-log.middleware";
import { HttpErrorFilter } from "./common/http-error.filter";
import { requestContextMiddleware } from "./common/request-context";
import { mountApiReference } from "./docs/api-reference";
import { HealthController } from "./operations/health.controller";
import { MetricsController } from "./operations/metrics.controller";
import { SubmitWagerTransactionController } from "./wagering/submit-wager-transaction.controller";
import { WagerTransactionQueriesController } from "./wagering/wager-transaction-queries.controller";
import { CreateWalletController } from "./wallets/create-wallet.controller";
import { ReconcileWalletController } from "./wallets/reconcile-wallet.controller";
import { WalletQueriesController } from "./wallets/wallet-queries.controller";

/** Business endpoints: one controller per use case / read model. */
export const BUSINESS_CONTROLLERS = [
  CreateWalletController,
  WalletQueriesController,
  ReconcileWalletController,
  SubmitWagerTransactionController,
  WagerTransactionQueriesController,
];

/** Always on, even on worker-only instances (probes and scrapes). */
export const OPERATIONS_CONTROLLERS = [HealthController, MetricsController];

/**
 * HTTP pipeline, in order: request ids + log context, access log, error
 * filter, API reference.
 */
export function configureHttpPipeline(
  app: INestApplication,
  logger: Logger,
  authMetrics: AuthMetrics,
  options: { apiReference: boolean },
): void {
  app.use(requestContextMiddleware);
  app.use(accessLogMiddleware(logger));
  app.useGlobalFilters(new HttpErrorFilter(logger, authMetrics));
  if (options.apiReference) mountApiReference(app);
}
