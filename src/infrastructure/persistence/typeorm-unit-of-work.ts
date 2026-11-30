import { DataSource } from "typeorm";
import { Metrics, ReadScope, TransactionScope, UnitOfWork } from "../../application/ports";
import { ConcurrencyConflictError, TransientInfrastructureError } from "../../application/errors";
import { translateDatabaseError } from "./pg-errors";
import { readScope, transactionScope } from "./typeorm-repositories";

/**
 * One SQL transaction per `run`, READ COMMITTED.
 *
 * READ COMMITTED + explicit `SELECT ... FOR NO KEY UPDATE` on the wallet is the
 * chosen concurrency model: each statement sees the latest committed data, so
 * once the lock is granted the wallet row, the idempotency lookup and the
 * reference lookup all reflect every earlier writer of that wallet.
 */
export class TypeOrmUnitOfWork implements UnitOfWork {
  constructor(
    private readonly dataSource: DataSource,
    private readonly metrics: Metrics,
  ) {}

  async run<T>(work: (scope: TransactionScope) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction("READ COMMITTED", (m) => work(transactionScope(m, this.metrics)));
    } catch (error) {
      throw this.translate(error);
    }
  }

  async read<T>(work: (scope: ReadScope) => Promise<T>): Promise<T> {
    try {
      return await work(readScope(this.dataSource.manager, this.metrics));
    } catch (error) {
      throw this.translate(error);
    }
  }

  private translate(error: unknown): unknown {
    const translated = translateDatabaseError(error);
    if (translated instanceof ConcurrencyConflictError) {
      if (translated.reason === "deadlock" || translated.reason === "serialization" || translated.reason === "unique_race") {
        this.metrics.lockConflict(translated.reason);
      }
    } else if (translated instanceof TransientInfrastructureError && translated.code === "LOCK_TIMEOUT") {
      this.metrics.lockConflict("lock_timeout");
    }
    return translated;
  }
}
