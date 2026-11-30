export const LOCAL_CLIENTS = ["provider-a", "provider-b", "wallet-platform", "finance-ops", "metrics-scraper"] as const;

export type LocalClient = (typeof LOCAL_CLIENTS)[number];

export function keycloakUrl(env: Record<string, string | undefined> = process.env): string {
  return env.KEYCLOAK_URL ?? `http://127.0.0.1:${env.KEYCLOAK_PORT ?? "8080"}`;
}

export function realmUrl(env: Record<string, string | undefined> = process.env): string {
  return `${keycloakUrl(env)}/realms/${env.KEYCLOAK_REALM ?? "wagering"}`;
}

export function clientSecret(clientId: string, env: Record<string, string | undefined> = process.env): string {
  const variable = `${clientId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_CLIENT_SECRET`;
  return env[variable] ?? `local-dev-only-${clientId}`;
}

export interface IssuedToken {
  accessToken: string;
  expiresAt: number;
}

export async function clientCredentialsToken(
  clientId: string,
  options: { secret?: string; env?: Record<string, string | undefined> } = {},
): Promise<IssuedToken> {
  const env = options.env ?? process.env;
  const secret = options.secret ?? clientSecret(clientId, env);
  const basic = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString("base64");
  const response = await fetch(`${realmUrl(env)}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`token request for ${clientId} failed with HTTP ${response.status}`);
  const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== "string") throw new Error(`token response for ${clientId} has no access token`);
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 60;
  return { accessToken: body.access_token, expiresAt: Date.now() + expiresIn * 1000 };
}

export class TokenCache {
  private readonly tokens = new Map<string, Promise<IssuedToken>>();
  issued = 0;

  constructor(
    private readonly refreshBeforeMs = 30_000,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  async get(clientId: string): Promise<string> {
    const current = await this.tokens.get(clientId)?.catch(() => undefined);
    if (current && current.expiresAt - Date.now() > this.refreshBeforeMs) return current.accessToken;
    const next = clientCredentialsToken(clientId, { env: this.env });
    this.tokens.set(clientId, next);
    this.issued += 1;
    return (await next).accessToken;
  }
}
