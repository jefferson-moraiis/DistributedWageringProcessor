/**
 * Injection tokens. Controllers depend on these narrow ports (one use case or
 * one read interface each), never on the whole container (dependency
 * inversion + interface segregation).
 */
export const TOKENS = {
  createWallet: Symbol("CreateWallet"),
  reconcileWallet: Symbol("ReconcileWallet"),
  walletQueries: Symbol("WalletQueries"),
  submitWager: Symbol("SubmitWagerTransaction"),
  transactionQueries: Symbol("TransactionQueries"),
  readiness: Symbol("ReadinessCheck"),
  metricsRegistry: Symbol("MetricsRegistry"),
  instanceId: Symbol("InstanceId"),
  lifecycle: Symbol("ServiceLifecycle"),
  accessTokenVerifier: Symbol("AccessTokenVerifier"),
  logger: Symbol("Logger"),
} as const;
