import { describe, expect, test } from "bun:test";
import { Money } from "../../src/domain/money/money";
import { CurrencyMismatchError, InvalidMoneyError } from "../../src/domain/shared/domain-error";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

describe("Money — parsing and scale", () => {
  test.each([
    ["25.00", "25.00"],
    ["25.5", "25.50"],
    ["25", "25.00"],
    ["0", "0.00"],
    ["0.01", "0.01"],
    ["999999999999999999.99", "999999999999999999.99"],
  ])("accepts %p and serializes with fixed scale 2 as %p", (input, expected) => {
    const money = brl(input);
    expect(money.amount).toBe(expected);
    expect(money.toJSON()).toEqual({ amount: expected, currency: "BRL" });
    expect(JSON.stringify(money)).toBe(`{"amount":"${expected}","currency":"BRL"}`);
  });

  test.each([
    "",
    " ",
    "NaN",
    "Infinity",
    "-Infinity",
    "1e3",
    "1E-2",
    "0x10",
    "-1.00",
    "+1.00",
    "1.",
    ".5",
    "01.00",
    "1.005",
    "10.123",
    "1,00",
    " 1.00",
    "1.00 ",
    "1000000000000000000.00",
  ])("rejects invalid contract amount %p", (amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  test("rejects non-string amounts (numbers must never carry money)", () => {
    expect(() => Money.from({ amount: 25 as unknown as string, currency: "BRL" })).toThrow(InvalidMoneyError);
    expect(() => Money.from({ amount: null as unknown as string, currency: "BRL" })).toThrow(InvalidMoneyError);
  });

  test.each(["brl", "BR", "BRLX", "", "R$"])("rejects invalid currency %p", (currency) => {
    expect(() => Money.from({ amount: "1.00", currency })).toThrow(InvalidMoneyError);
  });

  test("does not round: more precision than the scale is an error, not a truncation", () => {
    expect(() => brl("0.005")).toThrow(InvalidMoneyError);
    expect(() => brl("0.999")).toThrow(InvalidMoneyError);
  });

  test("persistence parsing accepts signed values but keeps the same grammar", () => {
    expect(Money.fromPersistence("-12.30", "BRL").amount).toBe("-12.30");
    expect(() => Money.fromPersistence("1.234", "BRL")).toThrow(InvalidMoneyError);
    expect(() => Money.fromPersistence("1e2", "BRL")).toThrow(InvalidMoneyError);
  });
});

describe("Money — arithmetic", () => {
  test("is exact where binary floating point is not", () => {
    // 0.1 + 0.2 !== 0.3 in IEEE-754; it must be exact here.
    expect(brl("0.10").add(brl("0.20")).equals(brl("0.30"))).toBe(true);
    let total = Money.zero("BRL");
    for (let i = 0; i < 1000; i++) total = total.add(brl("0.01"));
    expect(total.amount).toBe("10.00");
  });

  test("add / subtract / negate return new immutable instances", () => {
    const a = brl("100.00");
    const b = brl("80.00");
    const sum = a.add(b);
    expect(sum.amount).toBe("180.00");
    expect(a.amount).toBe("100.00");
    expect(a.subtract(b).amount).toBe("20.00");
    expect(b.subtract(a).amount).toBe("-20.00");
    expect(a.negate().amount).toBe("-100.00");
    expect(a.negate().negate().equals(a)).toBe(true);
  });

  test("predicates and comparisons", () => {
    expect(Money.zero("BRL").isZero()).toBe(true);
    expect(brl("0.01").isPositive()).toBe(true);
    expect(brl("0.01").negate().isNegative()).toBe(true);
    expect(brl("1.00").isLessThan(brl("1.01"))).toBe(true);
    expect(brl("1.01").isLessThan(brl("1.00"))).toBe(false);
    expect(brl("1.00").isGreaterThan(brl("0.99"))).toBe(true);
    expect(brl("1.00").equals(brl("1"))).toBe(true);
  });

  test("operations across currencies throw a domain error", () => {
    const usd = Money.from({ amount: "1.00", currency: "USD" });
    expect(() => brl("1.00").add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl("1.00").subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl("1.00").isLessThan(usd)).toThrow(CurrencyMismatchError);
    expect(brl("1.00").equals(usd)).toBe(false);
  });

  test("overflowing the persisted precision is rejected", () => {
    const max = brl("999999999999999999.99");
    expect(() => max.add(brl("0.01"))).toThrow(InvalidMoneyError);
  });

  test("toString is human readable", () => {
    expect(brl("7.5").toString()).toBe("7.50 BRL");
  });
});
