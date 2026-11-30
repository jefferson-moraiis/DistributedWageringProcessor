import { Money, MoneyProps } from "../../domain/money/money";
import { NotFoundError } from "../errors";
import { Logger, Metrics, ReconciliationReader } from "../ports";

export interface ReconciliationReport {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  /** stored - calculated */
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
  /** Machine-readable list of what did not match (empty when consistent). */
  issues: string[];
}

/**
 * Rebuilds the balance from the ledger and compares it with the materialized
 * balance. Divergences are never corrected here: they are logged at error
 * level, counted in a metric and reported in the response.
 */
export interface ReconcileWallet {
  execute(walletId: string): Promise<ReconciliationReport>;
}

export class ReconcileWalletUseCase implements ReconcileWallet {
  constructor(
    private readonly reader: ReconciliationReader,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
  ) {}

  async execute(walletId: string): Promise<ReconciliationReport> {
    const row = await this.reader.read(walletId);
    if (!row) {
      throw new NotFoundError("WALLET_NOT_FOUND", `wallet ${walletId} not found`);
    }
    const stored = Money.fromPersistence(row.storedBalance, row.currency);
    const calculated = Money.fromPersistence(row.calculatedBalance, row.currency);
    const difference = stored.subtract(calculated);

    const issues: string[] = [];
    if (!difference.isZero()) issues.push("BALANCE_MISMATCH");
    if (row.chainBreaks > 0) issues.push("LEDGER_CHAIN_BROKEN");
    if (row.versionGaps > 0) issues.push("LEDGER_VERSION_GAP");
    if (row.lastBalanceAfter !== null && !Money.fromPersistence(row.lastBalanceAfter, row.currency).equals(stored)) {
      issues.push("LAST_ENTRY_MISMATCH");
    }
    const expectedVersion = row.lastVersion ?? 1;
    if (expectedVersion !== row.walletVersion) issues.push("WALLET_VERSION_MISMATCH");

    const consistent = issues.length === 0;
    this.metrics.reconciliation(consistent);
    if (!consistent) {
      this.logger.error("wallet reconciliation found a divergence", {
        walletId,
        issues,
        difference: difference.amount,
        checkedEntries: row.entries,
      });
    } else {
      this.logger.info("wallet reconciled", { walletId, checkedEntries: row.entries });
    }

    return {
      walletId,
      storedBalance: stored.toJSON(),
      calculatedBalance: calculated.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: row.entries,
      issues,
    };
  }
}
