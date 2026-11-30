import { TransactionClaim } from "../../../application/ports";

/** Row shape returned by the claim statements (RETURNING id, wallet_id, request_id). */
export interface ClaimRow {
  id: string;
  wallet_id: string;
  request_id: string | null;
}

export const toClaim = (r: ClaimRow): TransactionClaim => ({
  transactionId: r.id,
  walletId: r.wallet_id,
  requestId: r.request_id ?? undefined,
});
