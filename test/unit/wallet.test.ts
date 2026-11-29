import { describe, expect, test } from "bun:test";
import { LedgerDirection, WalletLedgerEntry } from "../../src/domain/ledger/wallet-ledger-entry";
import { Money } from "../../src/domain/money/money";
import {
  CurrencyMismatchError,
  DomainInvariantError,
  InsufficientFundsError,
  InvalidMoneyError,
  UnbalancedLedgerEntryError,
} from "../../src/domain/shared/domain-error";
import { Wallet } from "../../src/domain/wallet/wallet";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const at = new Date("2026-07-29T15:00:00.000Z");

function openWallet(initial = "100.00") {
  return Wallet.open({
    id: "w-1",
    playerId: "p-1",
    initialBalance: brl(initial),
    at,
    opening: { transactionId: "tx-open", ledgerEntryId: "le-open" },
  });
}

describe("Wallet.open", () => {
  test("starts at version 1 with an OPENING credit entry for a positive balance", () => {
    const { wallet, openingEntry } = openWallet("1000.00");
    expect(wallet.version).toBe(1);
    expect(wallet.balance.amount).toBe("1000.00");
    expect(wallet.currency).toBe("BRL");
    expect(openingEntry).not.toBeNull();
    expect(openingEntry!.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry!.balanceBefore.amount).toBe("0.00");
    expect(openingEntry!.balanceAfter.amount).toBe("1000.00");
    expect(openingEntry!.walletVersion).toBe(1);
  });

  test("a zero balance produces no ledger entry", () => {
    const { wallet, openingEntry } = Wallet.open({ id: "w", playerId: "p", initialBalance: Money.zero("BRL"), at });
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeNull();
  });

  test("a positive balance without an OPENING transaction is refused", () => {
    expect(() => Wallet.open({ id: "w", playerId: "p", initialBalance: brl("1.00"), at })).toThrow(DomainInvariantError);
  });

  test("a negative initial balance is refused", () => {
    expect(() => Wallet.open({ id: "w", playerId: "p", initialBalance: Money.fromPersistence("-1.00", "BRL"), at })).toThrow(
      InvalidMoneyError,
    );
  });
});

describe("Wallet movements", () => {
  test("debit and credit move the balance, bump the version and return a balanced entry", () => {
    const { wallet } = openWallet("100.00");
    const debit = wallet.debit({ ledgerEntryId: "le-1", transactionId: "tx-1", money: brl("80.00"), at });
    expect(wallet.balance.amount).toBe("20.00");
    expect(wallet.version).toBe(2);
    expect(debit.balanceBefore.amount).toBe("100.00");
    expect(debit.balanceAfter.amount).toBe("20.00");
    expect(debit.walletVersion).toBe(2);
    expect(debit.isBalanced()).toBe(true);

    const credit = wallet.credit({ ledgerEntryId: "le-2", transactionId: "tx-2", money: brl("5.50"), at });
    expect(wallet.balance.amount).toBe("25.50");
    expect(wallet.version).toBe(3);
    expect(credit.direction).toBe(LedgerDirection.Credit);
  });

  test("never goes negative: a debit above the balance throws and leaves the wallet untouched", () => {
    const { wallet } = openWallet("100.00");
    expect(wallet.canDebit(brl("100.01"))).toBe(false);
    expect(() => wallet.debit({ ledgerEntryId: "le", transactionId: "tx", money: brl("100.01"), at })).toThrow(
      InsufficientFundsError,
    );
    expect(wallet.balance.amount).toBe("100.00");
    expect(wallet.version).toBe(1);
  });

  test("debiting the exact balance reaches zero", () => {
    const { wallet } = openWallet("100.00");
    wallet.debit({ ledgerEntryId: "le", transactionId: "tx", money: brl("100.00"), at });
    expect(wallet.balance.isZero()).toBe(true);
  });

  test("operation currency must equal the wallet currency", () => {
    const { wallet } = openWallet("100.00");
    const usd = Money.from({ amount: "1.00", currency: "USD" });
    expect(() => wallet.credit({ ledgerEntryId: "le", transactionId: "tx", money: usd, at })).toThrow(CurrencyMismatchError);
    expect(() => wallet.debit({ ledgerEntryId: "le", transactionId: "tx", money: usd, at })).toThrow(CurrencyMismatchError);
    expect(wallet.version).toBe(1);
  });

  test("zero movements are refused, so version only increments when the balance changes", () => {
    const { wallet } = openWallet("100.00");
    expect(() => wallet.credit({ ledgerEntryId: "le", transactionId: "tx", money: Money.zero("BRL"), at })).toThrow(
      InvalidMoneyError,
    );
    expect(wallet.version).toBe(1);
  });

  test("rehydrate restores state without revalidating", () => {
    const wallet = Wallet.rehydrate({
      id: "w",
      playerId: "p",
      currency: "BRL",
      balance: brl("42.00"),
      version: 7,
      createdAt: at,
      updatedAt: at,
    });
    expect(wallet.version).toBe(7);
    expect(wallet.balance.amount).toBe("42.00");
  });
});

describe("WalletLedgerEntry", () => {
  const base = {
    id: "le",
    walletId: "w",
    transactionId: "tx",
    walletVersion: 2,
    createdAt: at,
  };

  test("create validates the arithmetic", () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Debit,
        money: brl("10.00"),
        balanceBefore: brl("100.00"),
        balanceAfter: brl("91.00"),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
  });

  test("create refuses negative balances and non-positive amounts", () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Debit,
        money: brl("10.00"),
        balanceBefore: brl("5.00"),
        balanceAfter: Money.fromPersistence("-5.00", "BRL"),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Credit,
        money: Money.zero("BRL"),
        balanceBefore: brl("5.00"),
        balanceAfter: brl("5.00"),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
  });

  test("is structurally immutable", () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: LedgerDirection.Credit,
      money: brl("10.00"),
      balanceBefore: brl("0.00"),
      balanceAfter: brl("10.00"),
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { direction: string }).direction = "DEBIT";
    }).toThrow();
    expect(entry.signedAmount().amount).toBe("10.00");
  });
});
