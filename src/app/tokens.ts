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
