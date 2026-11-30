import { CurrencyMismatchError, InvalidMoneyError } from "../shared/domain-error";

/** Wire / persistence representation. `amount` is always a decimal string. */
export interface MoneyProps {
  amount: string;
  currency: string;
}

const SCALE = 2;
const FACTOR = 10n ** BigInt(SCALE);

/** Contract input: unsigned, no leading zeros, at most two decimals. */
const UNSIGNED_AMOUNT = /^(0|[1-9]\d*)(\.\d{1,2})?$/;
/** Persistence / internal input: same grammar, optionally signed. */
const SIGNED_AMOUNT = /^-?(0|[1-9]\d*)(\.\d{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;

/**
 * Largest absolute value representable by the `numeric(20,2)` columns used in
 * persistence (18 integer digits + 2 decimals). Anything above is rejected at
 * the boundary instead of overflowing in the database.
 */
const MAX_MINOR_UNITS = 10n ** 20n - 1n;

/**
 * Immutable monetary value.
 *
 * Internally the amount is kept as an integer number of minor units
 * (`bigint`, scale 2). There is no floating point anywhere: parsing is done
 * on the decimal string, arithmetic is integer arithmetic and serialization
 * formats the integer back with exactly two decimals. Nothing is ever rounded:
 * input with more precision than the scale is rejected.
 *
 * Every currency uses scale 2 (documented simplification).
 */
export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    public readonly currency: string,
  ) {}

  /**
   * Parses a contract value. Rejects negative values, empty strings, NaN,
   * Infinity, scientific notation, signs, whitespace, leading zeros and more
   * than two decimals.
   */
  static from(props: MoneyProps): Money {
    if (props === null || typeof props !== "object") {
      throw new InvalidMoneyError("money must be an object with amount and currency");
    }
    const currency = Money.parseCurrency(props.currency);
    if (typeof props.amount !== "string") {
      throw new InvalidMoneyError("amount must be a decimal string");
    }
    if (!UNSIGNED_AMOUNT.test(props.amount)) {
      throw new InvalidMoneyError(
        `invalid amount "${props.amount}": expected a non-negative decimal string with at most ${SCALE} decimals`,
      );
    }
    return new Money(Money.toMinorUnits(props.amount), currency);
  }

  /**
   * Rehydrates a value that is already trusted (database `numeric`, internal
   * computations). Accepts a sign because differences can be negative; still
   * refuses anything that is not an exact decimal with at most two places.
   */
  static fromPersistence(amount: string, currency: string): Money {
    const parsedCurrency = Money.parseCurrency(currency);
    if (typeof amount !== "string" || !SIGNED_AMOUNT.test(amount)) {
      throw new InvalidMoneyError(`invalid persisted amount "${String(amount)}"`);
    }
    return new Money(Money.toMinorUnits(amount), parsedCurrency);
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.parseCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.checked(this.minorUnits + other.minorUnits, this.currency);
  }

  /** False when `this + other` would leave the representable range (it never throws). */
  canAdd(other: Money): boolean {
    this.assertSameCurrency(other);
    const sum = this.minorUnits + other.minorUnits;
    return (sum < 0n ? -sum : sum) <= MAX_MINOR_UNITS;
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.checked(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  isGreaterThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits > other.minorUnits;
  }

  /** Value equality. Different currencies are simply "not equal". */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  /** Decimal string with exactly two places, e.g. "25.00" or "-0.50". */
  get amount(): string {
    const negative = this.minorUnits < 0n;
    const abs = negative ? -this.minorUnits : this.minorUnits;
    const integer = abs / FACTOR;
    const fraction = (abs % FACTOR).toString().padStart(SCALE, "0");
    return `${negative ? "-" : ""}${integer.toString()}.${fraction}`;
  }

  toJSON(): MoneyProps {
    return { amount: this.amount, currency: this.currency };
  }

  toString(): string {
    return `${this.amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static parseCurrency(currency: unknown): string {
    if (typeof currency !== "string" || !CURRENCY.test(currency)) {
      throw new InvalidMoneyError(`invalid currency "${String(currency)}": expected ISO-4217 alpha code`);
    }
    return currency;
  }

  private static toMinorUnits(amount: string): bigint {
    const negative = amount.startsWith("-");
    const unsigned = negative ? amount.slice(1) : amount;
    const [integerPart, fractionPart = ""] = unsigned.split(".");
    const minor = BigInt(integerPart ?? "0") * FACTOR + BigInt(fractionPart.padEnd(SCALE, "0") || "0");
    const signed = negative ? -minor : minor;
    Money.assertWithinBounds(signed);
    return signed;
  }

  private static checked(minorUnits: bigint, currency: string): Money {
    Money.assertWithinBounds(minorUnits);
    return new Money(minorUnits, currency);
  }

  private static assertWithinBounds(minorUnits: bigint): void {
    const abs = minorUnits < 0n ? -minorUnits : minorUnits;
    if (abs > MAX_MINOR_UNITS) {
      throw new InvalidMoneyError("amount exceeds the supported precision (18 integer digits)");
    }
  }
}
