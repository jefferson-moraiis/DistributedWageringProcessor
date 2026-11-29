import { createHash } from "node:crypto";

type Json = null | boolean | string | { [key: string]: Json } | Json[];

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit order (recursively),
 * no insignificant whitespace, `undefined` properties dropped. Numbers are not
 * allowed on purpose — every value hashed here is a string, boolean or null,
 * which removes any float-formatting ambiguity.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): Json {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalize(v);
    }
    return out;
  }
  throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`);
}

/** Lowercase hex SHA-256 of the canonical JSON (UTF-8). */
export function sha256OfCanonicalJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
