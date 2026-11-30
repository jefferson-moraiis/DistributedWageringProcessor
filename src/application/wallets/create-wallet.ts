import { Money } from "../../domain/money/money";
import { OutboxMessage } from "../../domain/messaging/outbox-message";
import { WagerTransactionProcessed, WalletBalanceChanged } from "../../domain/wagering/events";
import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { Wallet } from "../../domain/wallet/wallet";
import { sha256OfCanonicalJson } from "../canonical-json";
import { Clock, IdGenerator, Logger, Metrics, UnitOfWork } from "../ports";

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: Money;
  /** End-to-end id of the request (stored on the OPENING transaction, carried by its event). */
  requestId: string;
  /** Caller-level chain id; defaults to the requestId. */
  correlationId?: string | undefined;
}

export interface CreateWalletDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  metrics: Metrics;
  logger: Logger;
}

/**
 * Opens a wallet. A positive initial balance becomes an internal OPENING
 * transaction plus its CREDIT ledger entry, in the same SQL transaction as
 * the wallet row. A second wallet for the same (playerId, currency) fails on
 * the unique constraint and surfaces as WalletAlreadyExistsError.
 */
export interface CreateWallet {
  execute(cmd: CreateWalletCommand): Promise<Wallet>;
}

export class CreateWalletUseCase implements CreateWallet {
  constructor(private readonly deps: CreateWalletDeps) {}

  async execute(cmd: CreateWalletCommand): Promise<Wallet> {
    const { wallet, openingRecorded } = await this.deps.uow.run(async (scope) => {
      const now = this.deps.clock.now();
      const walletId = this.deps.ids.next();
      const opening = cmd.initialBalance.isPositive()
        ? { transactionId: this.deps.ids.next(), ledgerEntryId: this.deps.ids.next() }
        : undefined;

      const { wallet, openingEntry } = Wallet.open({
        id: walletId,
        playerId: cmd.playerId,
        initialBalance: cmd.initialBalance,
        at: now,
        opening,
      });
      await scope.wallets.insert(wallet);

      if (opening && openingEntry) {
        const tx = WagerTransaction.opening({
          id: opening.transactionId,
          walletId,
          playerId: cmd.playerId,
          money: cmd.initialBalance,
          payloadHash: sha256OfCanonicalJson({
            walletId,
            playerId: cmd.playerId,
            initialBalance: cmd.initialBalance.toJSON(),
          }),
          at: now,
          requestId: cmd.requestId,
        });
        await scope.transactions.insert(tx);
        await scope.ledger.append(openingEntry);
        const ctx = (eventId: string) => ({
          eventId,
          requestId: cmd.requestId,
          correlationId: cmd.correlationId ?? cmd.requestId,
          occurredAt: now,
        });
        // Like any applied transaction: processed + balance changed, same commit (EVT-01).
        await scope.outbox.enqueue([
          OutboxMessage.enqueue(WagerTransactionProcessed.from(tx, ctx(this.deps.ids.next()))),
          OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, openingEntry, ctx(this.deps.ids.next()))),
        ]);
        return { wallet, openingRecorded: true };
      }
      return { wallet, openingRecorded: false };
    });

    // After the commit, and only for an OPENING that exists (OBS-01).
    if (openingRecorded) {
      this.deps.metrics.transactionDecided({ source: "http", kind: "OPENING", status: "PROCESSED" });
    }
    this.deps.logger.info("wallet opened", { walletId: wallet.id, currency: wallet.currency });
    return wallet;
  }
}
