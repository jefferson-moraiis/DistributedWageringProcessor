import { z } from "zod";
import { ValidationError, ValidationIssue } from "../../application/errors";
import { Money } from "../../domain/money/money";
import { DomainError } from "../../domain/shared/domain-error";

/** Printable ASCII, no spaces. */
export const token = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[\x21-\x7E]+$/, "must be printable ASCII without spaces");

export const moneyContract = z.strictObject({
  amount: z.string(),
  currency: z.string(),
});

export const uuidParam = z.uuid();

export function issuesOf(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }));
}

/** Schema check that fails with a ValidationError (HTTP 400 / DLQ) listing every issue. */
export function parse<T>(schema: z.ZodType<T>, input: unknown, what = "payload"): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(`invalid ${what}`, issuesOf(result.error));
  }
  return result.data;
}

/** Decimal string -> Money, with the domain's rules (scale, currency), as a ValidationError. */
export function parseMoney(input: z.infer<typeof moneyContract>, path: string): Money {
  try {
    return Money.from(input);
  } catch (error) {
    if (error instanceof DomainError) {
      throw new ValidationError("invalid money", [{ path, message: error.message }], "INVALID_MONEY");
    }
    throw error;
  }
}
