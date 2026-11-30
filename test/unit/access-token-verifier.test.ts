import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { base64url, SignJWT } from "jose";
import { Permission } from "../../src/application/auth/principal";
import { AuthenticationError, IdentityProviderUnavailableError } from "../../src/application/errors";
import type { AuthMetrics, KeySetRefresh } from "../../src/application/ports";
import { JwtAccessTokenVerifier } from "../../src/infrastructure/auth/jwt-access-token-verifier";
import { RemoteKeySet, RemoteKeySetOptions } from "../../src/infrastructure/auth/remote-key-set";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { newSigningKey, TEST_AUDIENCE, TestIdentityProvider } from "../support/identity";

let idp: TestIdentityProvider;

beforeAll(async () => {
  idp = await TestIdentityProvider.start();
});

afterAll(() => {
  idp.setAvailable(true);
});

class RecordingMetrics implements AuthMetrics {
  readonly refreshes: KeySetRefresh[] = [];
  authRejected(): void {}
  keySetRefreshed(outcome: KeySetRefresh): void {
    this.refreshes.push(outcome);
  }
}

class ManualClock {
  constructor(public value = 1_000_000) {}
  readonly now = () => this.value;
  advance(ms: number) {
    this.value += ms;
  }
}

function setup(options: Partial<RemoteKeySetOptions> = {}, issuer = idp.issuer) {
  const metrics = new RecordingMetrics();
  const clock = new ManualClock();
  const keys = new RemoteKeySet(
    { url: new URL(idp.jwksUri), timeoutMs: 1_000, maxAgeMs: 60_000, cooldownMs: 1_000, maxStaleMs: 120_000, ...options },
    metrics,
    new JsonLogger({}, "error", () => {}),
    fetch,
    clock.now,
  );
  const verifier = new JwtAccessTokenVerifier(keys, {
    issuer,
    audience: TEST_AUDIENCE,
    algorithms: ["RS256"],
    clockToleranceSeconds: 5,
    providerClaim: "provider_id",
  });
  return { verifier, metrics, clock };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

const invalid = (error: unknown) => expect(error).toBeInstanceOf(AuthenticationError);

describe("access token validation", () => {
  test("a provider token becomes a provider principal with its own permissions", async () => {
    const { verifier } = setup();
    const principal = await verifier.verify(await idp.provider("provider-a"));
    expect(principal).toMatchObject({ kind: "provider", providerId: "provider-a", clientId: "provider-a" });
    expect([...principal.permissions].sort()).toEqual([Permission.ReadOwnWagers, Permission.SubmitWagers].sort());
  });

  test("a service token has no provider and only service permissions", async () => {
    const { verifier } = setup();
    const principal = await verifier.verify(await idp.service("wallet-platform"));
    expect(principal).toMatchObject({ kind: "service", providerId: undefined, clientId: "wallet-platform" });
    expect(principal.permissions.has(Permission.CreateWallets)).toBe(true);
    expect(principal.permissions.has(Permission.SubmitWagers)).toBe(false);
  });

  test("scopes are never granted across actor kinds, and unknown scopes are ignored", async () => {
    const { verifier } = setup();
    const provider = await verifier.verify(
      await idp.sign({ clientId: "provider-a", providerId: "provider-a", scopes: ["wagering:submit", "wallets:create", "wagering:audit", "openid"] }),
    );
    expect([...provider.permissions]).toEqual([Permission.SubmitWagers]);
    const service = await verifier.verify(await idp.sign({ clientId: "ops", scopes: ["wagering:submit", "wallets:read"] }));
    expect([...service.permissions]).toEqual([Permission.ReadWallets]);
  });

  test("malformed tokens are rejected before any key lookup", async () => {
    const { verifier, metrics } = setup();
    for (const token of ["", "abc", "a.b", "a.b.c.d", "eyJ.eyJ.", "x".repeat(9000), "a b.c.d"]) {
      const error = await rejection(verifier.verify(token));
      invalid(error);
      expect((error as AuthenticationError).reason).toBe("malformed_token");
    }
    expect(metrics.refreshes).toEqual([]);
  });

  test("a signature from a key the issuer never published is rejected, even with a published kid", async () => {
    const { verifier } = setup();
    const forger = await newSigningKey(idp.signingKey.kid);
    invalid(await rejection(verifier.verify(await idp.sign({ clientId: "provider-a", providerId: "provider-a", key: forger }))));
  });

  test("a tampered payload breaks the signature", async () => {
    const { verifier } = setup();
    const [header, , signature] = (await idp.provider("provider-a")).split(".");
    const forged = base64url.encode(JSON.stringify({ sub: "x", iss: idp.issuer, aud: TEST_AUDIENCE, provider_id: "provider-b" }));
    invalid(await rejection(verifier.verify(`${header}.${forged}.${signature}`)));
  });

  test("expired, not yet valid, wrong issuer and wrong audience are rejected", async () => {
    const { verifier } = setup();
    const now = Math.floor(Date.now() / 1000);
    const cases = {
      expired: await idp.sign({ clientId: "provider-a", providerId: "provider-a", issuedAtSeconds: now - 600, expiresInSeconds: 300 }),
      notYetValid: await idp.sign({ clientId: "provider-a", providerId: "provider-a", notBeforeSeconds: 120 }),
      wrongIssuer: await idp.sign({ clientId: "provider-a", providerId: "provider-a", claims: { iss: "http://127.0.0.1:1/realms/other" } }),
      wrongAudience: await idp.sign({ clientId: "provider-a", providerId: "provider-a", claims: { aud: "account" } }),
    };
    const details: Record<string, string | undefined> = {};
    for (const [name, token] of Object.entries(cases)) {
      const error = await rejection(verifier.verify(token));
      invalid(error);
      details[name] = (error as AuthenticationError).detail;
    }
    expect(details).toEqual({
      expired: "ERR_JWT_EXPIRED",
      notYetValid: "ERR_JWT_CLAIM_VALIDATION_FAILED:nbf:check_failed",
      wrongIssuer: "ERR_JWT_CLAIM_VALIDATION_FAILED:iss:check_failed",
      wrongAudience: "ERR_JWT_CLAIM_VALIDATION_FAILED:aud:check_failed",
    });
  });

  test("an expired token within the clock tolerance is still accepted", async () => {
    const { verifier } = setup();
    const now = Math.floor(Date.now() / 1000);
    const token = await idp.sign({ clientId: "provider-a", providerId: "provider-a", issuedAtSeconds: now - 302, expiresInSeconds: 300 });
    expect((await verifier.verify(token)).providerId).toBe("provider-a");
  });

  test("an ID token is not an access token", async () => {
    const { verifier } = setup();
    const error = await rejection(verifier.verify(await idp.sign({ clientId: "provider-a", providerId: "provider-a", claims: { typ: "ID" } })));
    invalid(error);
    expect((error as AuthenticationError).detail).toBe("not an access token");
  });

  test("required claims: subject, issued-at, client id; a provider claim must be an identifier", async () => {
    const { verifier } = setup();
    const noClient = await idp.sign({ clientId: "", providerId: "provider-a", claims: { azp: undefined } });
    const badProvider = await idp.sign({ clientId: "provider-a", claims: { provider_id: ["provider-a"] } });
    const noIat = await new SignJWT({ typ: "Bearer", azp: "provider-a" })
      .setProtectedHeader({ alg: "RS256", kid: idp.signingKey.kid })
      .setIssuer(idp.issuer)
      .setAudience(TEST_AUDIENCE)
      .setSubject("s")
      .setExpirationTime("5m")
      .sign(idp.signingKey.privateKey);
    for (const token of [noClient, badProvider, noIat]) invalid(await rejection(verifier.verify(token)));
  });

  test('alg "none" and symmetric algorithms are refused', async () => {
    const { verifier } = setup();
    const payload = base64url.encode(
      JSON.stringify({ iss: idp.issuer, aud: TEST_AUDIENCE, sub: "s", azp: "provider-a", typ: "Bearer", iat: 1, exp: 9_999_999_999 }),
    );
    const unsigned = `${base64url.encode(JSON.stringify({ alg: "none", typ: "JWT" }))}.${payload}.`;
    const fakeSignature = `${base64url.encode(JSON.stringify({ alg: "none" }))}.${payload}.AAAA`;
    const hmac = await new SignJWT({ typ: "Bearer", azp: "provider-a", provider_id: "provider-a" })
      .setProtectedHeader({ alg: "HS256", kid: idp.signingKey.kid })
      .setIssuer(idp.issuer)
      .setAudience(TEST_AUDIENCE)
      .setSubject("s")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(JSON.stringify(idp.signingKey.publicJwk)));
    for (const token of [unsigned, fakeSignature, hmac]) invalid(await rejection(verifier.verify(token)));
    expect(() => new JwtAccessTokenVerifier({ getKey: async () => ({}) as never }, {
      issuer: "x", audience: "y", algorithms: ["HS256"], clockToleranceSeconds: 0, providerClaim: "provider_id",
    })).toThrow("not allowed");
    expect(() => new JwtAccessTokenVerifier({ getKey: async () => ({}) as never }, {
      issuer: "x", audience: "y", algorithms: ["none"], clockToleranceSeconds: 0, providerClaim: "provider_id",
    })).toThrow("not allowed");
  });

  test("key URLs carried by the token (jku, x5u) are never fetched", async () => {
    const { verifier } = setup();
    const attacker = await TestIdentityProvider.start();
    const token = await attacker.sign({
      clientId: "provider-a",
      providerId: "provider-a",
      claims: { iss: idp.issuer },
      header: { jku: attacker.jwksUri, x5u: attacker.jwksUri },
    });
    invalid(await rejection(verifier.verify(token)));
    expect(attacker.jwksRequests).toBe(0);
  });
});

describe("signing key set cache", () => {
  test("concurrent cold requests share one fetch and all succeed", async () => {
    const { verifier, metrics } = setup();
    const token = await idp.provider("provider-a");
    const before = idp.jwksRequests;
    const results = await Promise.all(Array.from({ length: 20 }, () => verifier.verify(token)));
    expect(results.every((p) => p.providerId === "provider-a")).toBe(true);
    expect(idp.jwksRequests - before).toBe(1);
    expect(metrics.refreshes).toEqual(["fetched"]);
  });

  test("rotation: a new kid triggers a refresh, rate-limited by the cooldown", async () => {
    const { verifier, clock } = setup({ cooldownMs: 1_000 });
    const old = idp.signingKey;
    await verifier.verify(await idp.sign({ clientId: "provider-a", providerId: "provider-a", key: old }));
    const next = await newSigningKey();
    idp.publish([next, old]);
    try {
      const rotated = await idp.sign({ clientId: "provider-a", providerId: "provider-a", key: next });
      invalid(await rejection(verifier.verify(rotated)));
      clock.advance(1_001);
      expect((await verifier.verify(rotated)).providerId).toBe("provider-a");
      expect((await verifier.verify(await idp.sign({ clientId: "provider-a", providerId: "provider-a", key: old }))).providerId).toBe(
        "provider-a",
      );
    } finally {
      idp.publish([old]);
    }
  });

  test("identity provider unreachable and nothing cached: unavailable, never accepted", async () => {
    const { verifier } = setup();
    idp.setAvailable(false);
    try {
      expect(await rejection(verifier.verify(await idp.provider("provider-a")))).toBeInstanceOf(IdentityProviderUnavailableError);
    } finally {
      idp.setAvailable(true);
    }
  });

  test("unreachable after a fetch: known keys keep working until the stale limit, then unavailable", async () => {
    const { verifier, metrics, clock } = setup({ maxAgeMs: 10_000, cooldownMs: 1_000, maxStaleMs: 20_000 });
    const token = await idp.provider("provider-a");
    await verifier.verify(token);
    idp.setAvailable(false);
    try {
      clock.advance(15_000);
      expect((await verifier.verify(token)).providerId).toBe("provider-a");
      expect(metrics.refreshes).toEqual(["fetched", "failed", "served_stale"]);
      clock.advance(16_000);
      expect(await rejection(verifier.verify(token))).toBeInstanceOf(IdentityProviderUnavailableError);
    } finally {
      idp.setAvailable(true);
    }
    clock.advance(1_001);
    expect((await verifier.verify(token)).providerId).toBe("provider-a");
  });

  test("an unknown kid while the identity provider is down is unavailable, not a bad credential", async () => {
    const { verifier, clock } = setup();
    await verifier.verify(await idp.provider("provider-a"));
    const unpublished = await newSigningKey();
    idp.setAvailable(false);
    try {
      clock.advance(1_001);
      const error = await rejection(verifier.verify(await idp.sign({ clientId: "provider-a", providerId: "provider-a", key: unpublished })));
      expect(error).toBeInstanceOf(IdentityProviderUnavailableError);
    } finally {
      idp.setAvailable(true);
    }
  });

  test("a hanging key endpoint times out into unavailable", async () => {
    const hanging = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      const keys = new RemoteKeySet(
        { url: new URL(`http://127.0.0.1:${hanging.port}/certs`), timeoutMs: 200, maxAgeMs: 60_000, cooldownMs: 1_000, maxStaleMs: 0 },
        new RecordingMetrics(),
        new JsonLogger({}, "error", () => {}),
      );
      const verifier = new JwtAccessTokenVerifier(keys, {
        issuer: idp.issuer, audience: TEST_AUDIENCE, algorithms: ["RS256"], clockToleranceSeconds: 0, providerClaim: "provider_id",
      });
      const started = performance.now();
      expect(await rejection(verifier.verify(await idp.provider("provider-a")))).toBeInstanceOf(IdentityProviderUnavailableError);
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      hanging.stop(true);
    }
  });
});
