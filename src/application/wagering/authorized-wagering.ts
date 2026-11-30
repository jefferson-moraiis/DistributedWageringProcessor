import { WagerTransaction } from "../../domain/wagering/wager-transaction";
import { canReadWagersOf, requireActingProvider, requireReadingProvider, requireWagerReader } from "../auth/access-policy";
import { Principal } from "../auth/principal";
import { NotFoundError } from "../errors";
import { TransactionQueries } from "../queries";
import { SubmitWagerTransaction } from "./submit-wager-transaction";
import { ExecutionContext, WagerCommand, WagerOutcome } from "./wager-command";

export interface AuthorizedSubmitWagerTransaction {
  execute(principal: Principal, cmd: WagerCommand, ctx: ExecutionContext): Promise<WagerOutcome>;
}

export interface AuthorizedTransactionQueries {
  transaction(principal: Principal, transactionId: string): Promise<WagerTransaction>;
  transactionByExternalId(principal: Principal, providerId: string, externalTransactionId: string): Promise<WagerTransaction>;
  transactionsByRequestId(principal: Principal, requestId: string): Promise<WagerTransaction[]>;
}

export class AuthorizingSubmitWagerTransaction implements AuthorizedSubmitWagerTransaction {
  constructor(private readonly inner: SubmitWagerTransaction) {}

  async execute(principal: Principal, cmd: WagerCommand, ctx: ExecutionContext): Promise<WagerOutcome> {
    requireActingProvider(principal, cmd.providerId);
    return this.inner.execute(cmd, ctx);
  }
}

export class AuthorizingTransactionQueries implements AuthorizedTransactionQueries {
  constructor(private readonly inner: TransactionQueries) {}

  async transaction(principal: Principal, transactionId: string): Promise<WagerTransaction> {
    requireWagerReader(principal);
    const tx = await this.inner.transaction(transactionId);
    if (!canReadWagersOf(principal, tx.providerId)) {
      throw new NotFoundError("TRANSACTION_NOT_FOUND", `transaction ${transactionId} not found`);
    }
    return tx;
  }

  async transactionByExternalId(principal: Principal, providerId: string, externalTransactionId: string): Promise<WagerTransaction> {
    requireReadingProvider(principal, providerId);
    return this.inner.transactionByExternalId(providerId, externalTransactionId);
  }

  async transactionsByRequestId(principal: Principal, requestId: string): Promise<WagerTransaction[]> {
    requireWagerReader(principal);
    const items = await this.inner.transactionsByRequestId(requestId);
    return items.filter((tx) => canReadWagersOf(principal, tx.providerId));
  }
}
