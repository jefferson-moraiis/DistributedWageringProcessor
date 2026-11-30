import { TransactionClaim } from "../../../application/ports";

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
