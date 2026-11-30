import { CurrencyMismatchError, InvalidMoneyError } from "../shared/domain-error";

export interface MoneyProps {
  amount: string;
  currency: string;
}

const SCALE = 2;
const FACTOR = 10n ** BigInt(SCALE);

const UNSIGNED_AMOUNT = /^(0|[1-9]\d*)(\.\d{1,2})?$/;
const SIGNED_AMOUNT = /^-?(0|[1-9]\d*)(\.\d{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;

const MAX_MINOR_UNITS = 10n ** 20n - 1n;

export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    public readonly currency: string,
  ) {}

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

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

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
