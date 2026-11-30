import { createLocalJWKSet } from "jose";
import type { FlattenedJWSInput, JSONWebKeySet, JWTHeaderParameters } from "jose";
import type { AuthMetrics, Logger } from "../../application/ports";

export interface RemoteKeySetOptions {
  url: URL;
  timeoutMs: number;
  maxAgeMs: number;
  cooldownMs: number;
  maxStaleMs: number;
  maxBytes?: number;
}

export class KeySetUnavailableError extends Error {
  constructor(readonly detail: string) {
    super(`signing keys unavailable: ${detail}`);
    this.name = "KeySetUnavailableError";
  }
}

type LocalKeySet = ReturnType<typeof createLocalJWKSet>;

interface CachedKeySet {
  resolve: LocalKeySet;
  kids: ReadonlySet<string>;
  fetchedAt: number;
}

export class RemoteKeySet {
  private cached: CachedKeySet | undefined;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private lastFailure: string | undefined;
  private inflight: Promise<boolean> | undefined;

  constructor(
    private readonly options: RemoteKeySetOptions,
    private readonly metrics: AuthMetrics,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    if (options.url.protocol !== "https:" && options.url.protocol !== "http:") {
      throw new Error("the key set URL must be http(s)");
    }
  }

  readonly getKey = async (header: JWTHeaderParameters, token: FlattenedJWSInput) => {
    const keys = await this.current(header.kid);
    return keys.resolve(header, token);
  };

  private async current(kid: string | undefined): Promise<CachedKeySet> {
    if (this.inflight) await this.inflight;
    const now = this.now();
    const cached = this.cached;
    const coolingDown = now - this.lastAttemptAt < this.options.cooldownMs;

    if (cached && now - cached.fetchedAt < this.options.maxAgeMs) {
      if (kid === undefined || cached.kids.has(kid) || coolingDown) return cached;
      if (await this.refresh()) return this.cached!;
      throw new KeySetUnavailableError(`unknown key id and refresh failed (${this.lastFailure})`);
    }

    if (!coolingDown && (await this.refresh())) return this.cached!;

    const fallback = this.cached;
    if (fallback && this.now() - fallback.fetchedAt < this.options.maxAgeMs + this.options.maxStaleMs) {
      this.metrics.keySetRefreshed("served_stale");
      return fallback;
    }
    throw new KeySetUnavailableError(this.lastFailure ?? "never fetched");
  }

  private refresh(): Promise<boolean> {
    this.inflight ??= this.fetchKeySet().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchKeySet(): Promise<boolean> {
    this.lastAttemptAt = this.now();
    try {
      const response = await this.fetchImpl(this.options.url, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > (this.options.maxBytes ?? 512_000)) throw new Error("key set too large");
      const jwks = JSON.parse(text) as JSONWebKeySet;
      if (!Array.isArray(jwks?.keys)) throw new Error("not a JWK set");
      this.cached = {
        resolve: createLocalJWKSet(jwks),
        kids: new Set(jwks.keys.map((k) => k.kid).filter((k): k is string => typeof k === "string")),
        fetchedAt: this.now(),
      };
      this.lastFailure = undefined;
      this.metrics.keySetRefreshed("fetched");
      return true;
    } catch (error) {
      this.lastFailure = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
      this.metrics.keySetRefreshed("failed");
      this.logger.warn("signing key set refresh failed", { keySetUrl: this.options.url.href, error: this.lastFailure });
      return false;
    }
  }
}
