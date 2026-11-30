import { invertDirection, LedgerDirection } from "../ledger/wallet-ledger-entry";
import { Money } from "../money/money";
import {
  DomainInvariantError,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from "../shared/domain-error";
import { FailureCode, isBusinessFailure } from "./failure-code";

export enum WagerTransactionKind {
  /** Internal: opening credit of a wallet. Never accepted from the API or the queue. */
  Opening = "OPENING",
  Bet = "BET",
  Win = "WIN",
  Loss = "LOSS",
  Refund = "REFUND",
  Rollback = "ROLLBACK",
}

export enum WagerTransactionStatus {
  /**
   * Accepted, not applied yet. Persisted at intake, in its own commit, before
   * the transaction is applied: a row that stays PENDING marks a request that
   * was interrupted (crash, lost connection) and is visible until a retry with
   * the same key or the stalled-transaction worker finishes it.
   */
  Pending = "PENDING",
  /** Waiting for the referenced transaction to arrive. */
  PendingReference = "PENDING_REFERENCE",
  /** Applied (terminal). */
  Processed = "PROCESSED",
  /** Business rule violation (terminal). */
  Rejected = "REJECTED",
  /** Permanent infrastructure error (terminal, auditable). */
  Failed = "FAILED",
}

/** Kinds a provider may submit. */
export const EXTERNAL_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;
export type ExternalWagerKind = (typeof EXTERNAL_KINDS)[number];

/** providerId reserved for transactions the platform creates itself. */
export const INTERNAL_PROVIDER_ID = "internal";

const TERMINAL: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/**
 * Valid transitions. Anything not listed (in particular, anything leaving a
 * terminal state) raises InvalidTransactionStateError.
 *
 *   PENDING           -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE
 *   PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE (retry rescheduled)
 */
const TRANSITIONS: Readonly<Record<WagerTransactionStatus, readonly WagerTransactionStatus[]>> = {
  [WagerTransactionStatus.Pending]: [
    WagerTransactionStatus.Processed,
    WagerTransactionStatus.Rejected,
    WagerTransactionStatus.Failed,
    WagerTransactionStatus.PendingReference,
  ],
  [WagerTransactionStatus.PendingReference]: [
    WagerTransactionStatus.Processed,
    WagerTransactionStatus.Rejected,
    WagerTransactionStatus.Failed,
    WagerTransactionStatus.PendingReference,
  ],
  [WagerTransactionStatus.Processed]: [],
  [WagerTransactionStatus.Rejected]: [],
  [WagerTransactionStatus.Failed]: [],
};

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string | undefined;
  createdAt: Date;
  /** End-to-end id of the request that brought this transaction in (observability). */
  requestId?: string | undefined;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  status: WagerTransactionStatus;
  referenceTransactionId?: string | undefined;
  failureCode?: FailureCode | undefined;
  processedAt?: Date | undefined;
  /** Balance observed when the transaction reached its current status (returned on replay). */
  observedBalance?: Money | undefined;
  referenceAttempts: number;
  nextReferenceAttemptAt?: Date | undefined;
  updatedAt: Date;
}

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    /** id at the provider — not the internal id */
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAt: Date | undefined,
    private _observedBalance: Money | undefined,
    private _referenceAttempts: number,
    private _nextReferenceAttemptAt: Date | undefined,
    private _updatedAt: Date,
    /** End-to-end id of the request that brought this transaction in. */
    public readonly requestId: string | undefined,
  ) {}

  /** Born PENDING. Validates the reference requirement per kind. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new InvalidWagerTransactionError("OPENING is internal and cannot be submitted");
    }
    if (!(EXTERNAL_KINDS as readonly string[]).includes(props.kind)) {
      throw new InvalidWagerTransactionError(`unknown kind "${String(props.kind)}"`);
    }
    for (const field of ["id", "providerId", "externalTransactionId", "idempotencyKey", "walletId", "playerId", "roundId", "gameId"] as const) {
      if (typeof props[field] !== "string" || props[field].length === 0) {
        throw new InvalidWagerTransactionError(`${field} is required`);
      }
    }
    if (props.providerId === INTERNAL_PROVIDER_ID) {
      throw new InvalidWagerTransactionError(`providerId "${INTERNAL_PROVIDER_ID}" is reserved`);
    }
    const reference = props.referenceExternalTransactionId;
    const requiresReference = props.kind === WagerTransactionKind.Refund || props.kind === WagerTransactionKind.Rollback;
    if (requiresReference && !reference) {
      throw new InvalidWagerTransactionError(`${props.kind} requires referenceExternalTransactionId`);
    }
    if (props.kind === WagerTransactionKind.Bet && reference) {
      throw new InvalidWagerTransactionError("BET does not accept a reference");
    }
    if (reference && reference === props.externalTransactionId) {
      throw new InvalidWagerTransactionError("a transaction cannot reference itself");
    }
    if (props.money.isNegative()) {
      throw new InvalidWagerTransactionError("amount must not be negative");
    }
    if (props.kind !== WagerTransactionKind.Loss && !props.money.isPositive()) {
      throw new InvalidWagerTransactionError(`${props.kind} amount must be greater than zero`);
    }
    return WagerTransaction.build({
      ...props,
      referenceExternalTransactionId: reference || undefined,
      status: WagerTransactionStatus.Pending,
      referenceAttempts: 0,
      updatedAt: props.createdAt,
    });
  }

  /** Internal OPENING credit, created already PROCESSED together with the wallet. */
  static opening(props: {
    id: string;
    walletId: string;
    playerId: string;
    money: Money;
    payloadHash: string;
    at: Date;
    requestId?: string | undefined;
  }): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new InvalidWagerTransactionError("OPENING amount must be greater than zero");
    }
    const tx = WagerTransaction.build({
      id: props.id,
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `wallet-opening:${props.walletId}`,
      idempotencyKey: `${INTERNAL_PROVIDER_ID}:wallet-opening:${props.walletId}`,
      payloadHash: props.payloadHash,
      walletId: props.walletId,
      playerId: props.playerId,
      roundId: "wallet-opening",
      gameId: INTERNAL_PROVIDER_ID,
      kind: WagerTransactionKind.Opening,
      money: props.money,
      referenceExternalTransactionId: undefined,
      createdAt: props.at,
      status: WagerTransactionStatus.Pending,
      referenceAttempts: 0,
      updatedAt: props.at,
      requestId: props.requestId,
    });
    tx.markProcessed(undefined, props.at, props.money);
    return tx;
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return WagerTransaction.build(state);
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }
  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }
  get processedAt(): Date | undefined {
    return this._processedAt;
  }
  get observedBalance(): Money | undefined {
    return this._observedBalance;
  }
  get referenceAttempts(): number {
    return this._referenceAttempts;
  }
  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }
  get updatedAt(): Date {
    return this._updatedAt;
  }

  // ---- transitions -------------------------------------------------------

  markProcessed(referenceTransactionId: string | undefined, at: Date, observedBalance: Money): void {
    this.transitionTo(WagerTransactionStatus.Processed);
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
    this._observedBalance = observedBalance;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  /** PENDING -> PENDING_REFERENCE (first time the reference is missing). */
  markPendingReference(observedBalance: Money, nextAttemptAt: Date, at: Date): void {
    if (this._status !== WagerTransactionStatus.Pending) {
      throw new InvalidTransactionStateError(`cannot park transaction ${this.id} from ${this._status}`);
    }
    if (!this.hasReference()) {
      throw new DomainInvariantError("only transactions with a reference can wait for it");
    }
    this.transitionTo(WagerTransactionStatus.PendingReference);
    this._observedBalance = observedBalance;
    this._nextReferenceAttemptAt = nextAttemptAt;
    this._updatedAt = at;
  }

  /** PENDING_REFERENCE -> PENDING_REFERENCE: one more failed resolution attempt. */
  scheduleReferenceRetry(nextAttemptAt: Date, at: Date): void {
    if (this._status !== WagerTransactionStatus.PendingReference) {
      throw new InvalidTransactionStateError(`cannot reschedule transaction ${this.id} from ${this._status}`);
    }
    this._referenceAttempts += 1;
    this._nextReferenceAttemptAt = nextAttemptAt;
    this._updatedAt = at;
  }

  reject(code: FailureCode, at: Date, observedBalance?: Money): void {
    if (!isBusinessFailure(code)) {
      throw new DomainInvariantError(`${code} is not a business rejection code`);
    }
    this.transitionTo(WagerTransactionStatus.Rejected);
    this._failureCode = code;
    this._observedBalance = observedBalance;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  fail(code: FailureCode, at: Date): void {
    if (isBusinessFailure(code)) {
      throw new DomainInvariantError(`${code} is a business code; use reject()`);
    }
    this.transitionTo(WagerTransactionStatus.Failed);
    this._failureCode = code;
    this._nextReferenceAttemptAt = undefined;
    this._updatedAt = at;
  }

  // ---- domain queries ----------------------------------------------------

  isTerminal(): boolean {
    return TERMINAL.has(this._status);
  }

  /** Registered at intake but not applied yet (in flight, or interrupted). */
  awaitsProcessing(): boolean {
    return this._status === WagerTransactionStatus.Pending;
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  hasReference(): boolean {
    return this.referenceExternalTransactionId !== undefined;
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /** Kinds this transaction may point to through its reference. */
  allowedReferenceKinds(): readonly WagerTransactionKind[] {
    switch (this.kind) {
      case WagerTransactionKind.Refund:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Loss:
        return [WagerTransactionKind.Bet];
      case WagerTransactionKind.Rollback:
        return [WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund];
      default:
        return [];
    }
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
      case WagerTransactionKind.Opening:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (!reference) {
          throw new DomainInvariantError("ROLLBACK direction depends on its reference");
        }
        return invertDirection(reference.ledgerDirectionFor());
      case WagerTransactionKind.Loss:
        throw new DomainInvariantError("LOSS does not move the balance");
    }
  }

  toState(): WagerTransactionState {
    return {
      id: this.id,
      providerId: this.providerId,
      externalTransactionId: this.externalTransactionId,
      idempotencyKey: this.idempotencyKey,
      payloadHash: this.payloadHash,
      walletId: this.walletId,
      playerId: this.playerId,
      roundId: this.roundId,
      gameId: this.gameId,
      kind: this.kind,
      money: this.money,
      referenceExternalTransactionId: this.referenceExternalTransactionId,
      createdAt: this.createdAt,
      status: this._status,
      referenceTransactionId: this._referenceTransactionId,
      failureCode: this._failureCode,
      processedAt: this._processedAt,
      observedBalance: this._observedBalance,
      referenceAttempts: this._referenceAttempts,
      nextReferenceAttemptAt: this._nextReferenceAttemptAt,
      updatedAt: this._updatedAt,
      requestId: this.requestId,
    };
  }

  private transitionTo(next: WagerTransactionStatus): void {
    if (!TRANSITIONS[this._status].includes(next)) {
      throw new InvalidTransactionStateError(`transaction ${this.id}: ${this._status} -> ${next} is not allowed`);
    }
    this._status = next;
  }

  private static build(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
      state.observedBalance,
      state.referenceAttempts,
      state.nextReferenceAttemptAt,
      state.updatedAt,
      state.requestId,
    );
  }
}
