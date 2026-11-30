import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK, JWTPayload } from "jose";

export const TEST_AUDIENCE = "wagering-api";

const PROVIDER_SCOPES = ["wagering:submit", "wagering:read"];

export const SERVICE_IDENTITIES = {
  "wallet-platform": ["wallets:create", "wallets:fund", "wallets:read"],
  "finance-ops": ["wallets:read", "wallets:reconcile", "wagering:audit"],
  "metrics-scraper": ["metrics:read"],
} as const;

export type ServiceIdentity = keyof typeof SERVICE_IDENTITIES;

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

export interface TokenOptions {
  scopes?: string[];
  providerId?: string | null;
  claims?: JWTPayload;
  header?: Record<string, unknown>;
  key?: SigningKey;
  expiresInSeconds?: number;
  notBeforeSeconds?: number;
  issuedAtSeconds?: number;
}

export async function newSigningKey(kid = `kid-${Bun.randomUUIDv7()}`): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, publicJwk };
}

export class TestIdentityProvider {
  private keys: SigningKey[];
  private available = true;
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();
  jwksRequests = 0;

  private constructor(
    private readonly server: ReturnType<typeof Bun.serve>,
    initialKey: SigningKey,
  ) {
    this.keys = [initialKey];
  }

  static async start(): Promise<TestIdentityProvider> {
    const key = await newSigningKey();
    let self: TestIdentityProvider | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (!self || path !== "/realms/test/protocol/openid-connect/certs") return new Response("not found", { status: 404 });
        self.jwksRequests += 1;
        if (!self.available) return new Response("unavailable", { status: 503 });
        return Response.json({ keys: self.keys.map((k) => k.publicJwk) });
      },
    });
    server.unref();
    self = new TestIdentityProvider(server, key);
    return self;
  }

  get issuer(): string {
    return `http://127.0.0.1:${this.server.port}/realms/test`;
  }

  get jwksUri(): string {
    return `${this.issuer}/protocol/openid-connect/certs`;
  }

  env(): Record<string, string> {
    return {
      AUTH_ISSUER: this.issuer,
      AUTH_JWKS_URI: this.jwksUri,
      AUTH_AUDIENCE: TEST_AUDIENCE,
      AUTH_JWKS_COOLDOWN_MS: "200",
      AUTH_JWKS_MAX_AGE_MS: "60000",
    };
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  publish(keys: SigningKey[]): void {
    this.keys = keys;
  }

  get signingKey(): SigningKey {
    return this.keys[0]!;
  }

  async sign(options: TokenOptions & { clientId: string }): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const key = options.key ?? this.signingKey;
    const claims: JWTPayload = {
      typ: "Bearer",
      azp: options.clientId,
      scope: (options.scopes ?? []).join(" "),
      ...(options.providerId ? { provider_id: options.providerId } : {}),
      ...options.claims,
    };
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: key.kid, ...options.header })
      .setIssuer(typeof claims.iss === "string" ? claims.iss : this.issuer)
      .setAudience(claims.aud ?? TEST_AUDIENCE)
      .setSubject(typeof claims.sub === "string" ? claims.sub : `service-account-${options.clientId}`)
      .setIssuedAt(options.issuedAtSeconds ?? now)
      .setExpirationTime((options.issuedAtSeconds ?? now) + (options.expiresInSeconds ?? 300));
    if (options.notBeforeSeconds !== undefined) jwt.setNotBefore(now + options.notBeforeSeconds);
    return jwt.sign(key.privateKey);
  }

  provider(providerId: string, options: TokenOptions = {}): Promise<string> {
    return this.cached(`provider:${providerId}`, options, () =>
      this.sign({ clientId: providerId, providerId, scopes: PROVIDER_SCOPES, ...options }),
    );
  }

  service(identity: ServiceIdentity, options: TokenOptions = {}): Promise<string> {
    return this.cached(`service:${identity}`, options, () =>
      this.sign({ clientId: identity, scopes: [...SERVICE_IDENTITIES[identity]], ...options }),
    );
  }

  private async cached(name: string, options: TokenOptions, issue: () => Promise<string>): Promise<string> {
    if (Object.keys(options).length > 0) return issue();
    const hit = this.cache.get(name);
    const signingKid = this.signingKey.kid;
    if (hit && hit.expiresAt > Date.now() + 30_000 && hit.token.length > 0 && this.cache.get(`${name}#kid`)?.token === signingKid) {
      return hit.token;
    }
    const token = await issue();
    this.cache.set(name, { token, expiresAt: Date.now() + 300_000 });
    this.cache.set(`${name}#kid`, { token: signingKid, expiresAt: Number.POSITIVE_INFINITY });
    return token;
  }
}

let shared: Promise<TestIdentityProvider> | undefined;

export function testIdentityProvider(): Promise<TestIdentityProvider> {
  shared ??= TestIdentityProvider.start();
  return shared;
}
