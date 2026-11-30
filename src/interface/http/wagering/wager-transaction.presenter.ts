import { WagerResult } from "../../../application/wagering/wager-command";
import { WagerTransaction, WagerTransactionStatus } from "../../../domain/wagering/wager-transaction";

/** Full transaction, as returned by the query endpoints. */
export const transactionView = (t: WagerTransaction) => ({
  transactionId: t.id,
  providerId: t.providerId,
  externalTransactionId: t.externalTransactionId,
  walletId: t.walletId,
  playerId: t.playerId,
  roundId: t.roundId,
  gameId: t.gameId,
  kind: t.kind,
  money: t.money.toJSON(),
  status: t.status,
  failureCode: t.failureCode ?? null,
  referenceExternalTransactionId: t.referenceExternalTransactionId ?? null,
  referenceTransactionId: t.referenceTransactionId ?? null,
  balance: t.observedBalance?.toJSON() ?? null,
  /** The request that brought the transaction in (search logs by it). */
  requestId: t.requestId ?? null,
  createdAt: t.createdAt.toISOString(),
  processedAt: t.processedAt?.toISOString() ?? null,
});

/** Answer to a submission (same shape on the first call and on replays). */
export const submissionView = (result: WagerResult) => ({
  transactionId: result.transactionId,
  status: result.status,
  balance: result.balance,
  idempotentReplay: result.idempotentReplay,
  ...(result.failureCode ? { failureCode: result.failureCode } : {}),
});

/** Status of a submission (see the contract in common/error-mapping.ts). */
export function statusForWagerResult(result: WagerResult): number {
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return result.idempotentReplay ? 200 : 201;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    case WagerTransactionStatus.Rejected:
      return 422;
    case WagerTransactionStatus.Failed:
      return 500;
  }
}
