import { Clock, IdGenerator, IntakeResult, WagerIntakeStore } from "../ports";
import { ExecutionContext, newWagerTransaction, WagerCommand } from "./wager-command";

export type { IntakeResult };

/**
 * Step 1 of a submission: make the request durable before applying it.
 *
 * The transaction is written as PENDING in its own commit, so a request that
 * is interrupted afterwards (process killed, connection lost) leaves a
 * visible, queryable trace instead of nothing. Step 2 (the wallet-locked
 * settlement) then moves it out of PENDING; if it never runs, a retry with
 * the same key or the stalled-transaction worker resumes it.
 */
export interface WagerIntake {
  register(cmd: WagerCommand, payloadHash: string, ctx: ExecutionContext): Promise<IntakeResult>;
}

export interface WagerIntakeDeps {
  store: WagerIntakeStore;
  clock: Clock;
  ids: IdGenerator;
}

export class PersistentWagerIntake implements WagerIntake {
  constructor(private readonly deps: WagerIntakeDeps) {}

  register(cmd: WagerCommand, payloadHash: string, ctx: ExecutionContext): Promise<IntakeResult> {
    // The domain factory validates the per-kind rules before anything is stored.
    const tx = newWagerTransaction(cmd, {
      id: this.deps.ids.next(),
      payloadHash,
      requestId: ctx.requestId,
      createdAt: this.deps.clock.now(),
    });
    return this.deps.store.registerPending(tx);
  }
}
