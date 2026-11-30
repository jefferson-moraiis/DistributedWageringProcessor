import { Clock, IdGenerator, IntakeResult, WagerIntakeStore } from "../ports";
import { ExecutionContext, newWagerTransaction, WagerCommand } from "./wager-command";

export type { IntakeResult };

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
    const tx = newWagerTransaction(cmd, {
      id: this.deps.ids.next(),
      payloadHash,
      requestId: ctx.requestId,
      createdAt: this.deps.clock.now(),
    });
    return this.deps.store.registerPending(tx);
  }
}
