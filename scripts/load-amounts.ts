/**
 * Amounts for the load test, built without floating point (FIN-01): a random
 * integer number of cents, carried as a bigint and formatted as the decimal
 * string the API takes. `random` is only used to pick an integer.
 */
export function randomAmount(minCents: bigint, maxCents: bigint, random: () => number = Math.random): string {
  const span = maxCents - minCents + 1n;
  const cents = minCents + (BigInt(Math.floor(random() * Number(span))) % span);
  return formatCents(cents);
}

export function formatCents(cents: bigint): string {
  if (cents < 0n) throw new Error("negative amount");
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}
