import { InvalidWagerTransactionError } from "../shared/domain-error";
import { FailureCode } from "./failure-code";
import { ExternalWagerKind } from "./wager-transaction";

export interface UnknownWalletRejectionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  /** The walletId the request named; it does not exist, so there is no FK. */
  walletId: string;
  playerId: string;
  kind: ExternalWagerKind;
  requestId: string | undefined;
  createdAt: Date;
}

/**
 * The decision for a request whose wallet does not exist (WALLET_NOT_FOUND).
 *
 * A WagerTransaction cannot hold it: its row references the wallet. Without
 * a record of its own, every resend of the same key would be decided again
 * and publish another rejection event (IDEM-01). This record makes the
 * decision durable: same key + same payload replays it, anything else is a
 * conflict, exactly like a stored transaction. Immutable once recorded.
 */
export class UnknownWalletRejection {
  readonly failureCode = FailureCode.WalletNotFound;

  private constructor(private readonly state: UnknownWalletRejectionState) {
    Object.freeze(this);
  }

  static record(state: UnknownWalletRejectionState): UnknownWalletRejection {
    for (const field of ["id", "providerId", "externalTransactionId", "idempotencyKey", "payloadHash", "walletId", "playerId"] as const) {
      if (!state[field]) throw new InvalidWagerTransactionError(`${field} is required`);
    }
    return new UnknownWalletRejection({ ...state, createdAt: new Date(state.createdAt.getTime()) });
  }

  static rehydrate(state: UnknownWalletRejectionState): UnknownWalletRejection {
    return new UnknownWalletRejection({ ...state, createdAt: new Date(state.createdAt.getTime()) });
  }

  get id(): string {
    return this.state.id;
  }
  get idempotencyKey(): string {
    return this.state.idempotencyKey;
  }
  get providerId(): string {
    return this.state.providerId;
  }
  get externalTransactionId(): string {
    return this.state.externalTransactionId;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.state.payloadHash === payloadHash;
  }

  toState(): UnknownWalletRejectionState {
    return { ...this.state, createdAt: new Date(this.state.createdAt.getTime()) };
  }
}
