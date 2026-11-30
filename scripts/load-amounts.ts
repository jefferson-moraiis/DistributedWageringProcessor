export function randomAmount(minCents: bigint, maxCents: bigint, random: () => number = Math.random): string {
  const span = maxCents - minCents + 1n;
  const cents = minCents + (BigInt(Math.floor(random() * Number(span))) % span);
  return formatCents(cents);
}

export function formatCents(cents: bigint): string {
  if (cents < 0n) throw new Error("negative amount");
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}
