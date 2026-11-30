import { Logger, OutboxStore } from "../application/ports";
import { SubmitWagerTransaction } from "../application/wagering/submit-wager-transaction";
import { ExecutionContext, WagerCommand, WagerOutcome } from "../application/wagering/wager-command";
import { IntakeResult, WagerIntake } from "../application/wagering/wager-intake";
import { OutboxMessage } from "../domain/messaging/outbox-message";

/*
 * Test-only crash points (FAULT_INJECTION; forced off in production).
 *
 * Each one is a decorator over a port: the production classes carry no test
 * hooks, and the container wraps the real implementation only when a fault
 * is configured. Liskov holds: the decorator is a drop-in for the port.
 */

export type FaultInjection = "none" | "crash-after-intake" | "crash-after-commit-before-ack" | "crash-after-outbox-claim";

function crash(logger: Logger, point: string, fields: Record<string, unknown> = {}): Promise<never> {
  logger.warn(`fault injection: crashing ${point}`, fields);
  process.kill(process.pid, "SIGKILL");
  // SIGKILL is not instantaneous; never let the caller continue.
  return new Promise<never>(() => undefined);
}

/** Dies right after the PENDING row is committed, before the transaction is applied. */
export class CrashAfterIntake implements WagerIntake {
  constructor(
    private readonly inner: WagerIntake,
    private readonly logger: Logger,
  ) {}

  async register(cmd: WagerCommand, payloadHash: string, ctx: ExecutionContext): Promise<IntakeResult> {
    const result = await this.inner.register(cmd, payloadHash, ctx);
    if (result === "registered") return crash(this.logger, "after intake");
    return result;
  }
}

/** Dies after the settlement committed, before the caller (SQS consumer) acks the message. */
export class CrashAfterCommit implements SubmitWagerTransaction {
  constructor(
    private readonly inner: SubmitWagerTransaction,
    private readonly logger: Logger,
  ) {}

  async execute(cmd: WagerCommand, ctx: ExecutionContext): Promise<WagerOutcome> {
    await this.inner.execute(cmd, ctx);
    return crash(this.logger, "after commit, before ack");
  }
}

/** Dies holding a fresh outbox lease, before anything is published. */
export class CrashAfterOutboxClaim implements OutboxStore {
  constructor(
    private readonly inner: OutboxStore,
    private readonly logger: Logger,
  ) {}

  async claimDue(owner: string, limit: number, leaseMs: number): Promise<OutboxMessage[]> {
    const claimed = await this.inner.claimDue(owner, limit, leaseMs);
    if (claimed.length) return crash(this.logger, "after outbox claim", { claimed: claimed.length });
    return claimed;
  }
  markPublished(ids: string[], at: Date): Promise<void> {
    return this.inner.markPublished(ids, at);
  }
  reschedule(message: OutboxMessage, error: string): Promise<void> {
    return this.inner.reschedule(message, error);
  }
  backlog(): Promise<{ pending: number; oldestAgeSeconds: number }> {
    return this.inner.backlog();
  }
}
