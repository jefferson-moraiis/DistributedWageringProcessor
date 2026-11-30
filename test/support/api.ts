import { ServiceIdentity, testIdentityProvider } from "./identity";

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

export interface WagerBody {
  providerId?: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId?: string;
  gameId?: string;
  kind: string;
  money: { amount: string; currency: string };
  referenceExternalTransactionId?: string;
}

export interface WalletRef {
  id: string;
  playerId: string;
}

const uuid = () => Bun.randomUUIDv7();

export type Caller = { provider: string } | { service: ServiceIdentity } | "anonymous";

export function callerFor(method: string, path: string, body: unknown): Caller {
  const route = path.split("?")[0]!;
  if (route.startsWith("/health") || route.startsWith("/docs") || route === "/openapi.json") return "anonymous";
  if (route === "/metrics") return { service: "metrics-scraper" };
  if (route.startsWith("/wallets")) return { service: route.endsWith("/reconciliation") ? "finance-ops" : "wallet-platform" };
  const byProvider = /^\/providers\/([^/]+)\//.exec(route);
  if (byProvider) return { provider: decodeURIComponent(byProvider[1]!) };
  if (method === "POST" && route === "/wagering/transactions") {
    const providerId = (body as { providerId?: unknown } | undefined)?.providerId;
    return { provider: typeof providerId === "string" && providerId ? providerId : "provider-a" };
  }
  return { service: "finance-ops" };
}

export async function bearerFor(caller: Caller): Promise<Record<string, string>> {
  if (caller === "anonymous") return {};
  const idp = await testIdentityProvider();
  const token = "provider" in caller ? await idp.provider(caller.provider) : await idp.service(caller.service);
  return { authorization: `Bearer ${token}` };
}

/** Thin HTTP client over one or more instances (round-robin). */
export class Api {
  private next = 0;

  constructor(private readonly baseUrls: string[]) {}

  private base(): string {
    const url = this.baseUrls[this.next % this.baseUrls.length]!;
    this.next += 1;
    return url;
  }

  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    baseUrl = this.base(),
  ): Promise<ApiResponse<T>> {
    const explicit = Object.keys(headers).find((h) => h.toLowerCase() === "authorization");
    const auth = explicit === undefined ? await bearerFor(callerFor(method, path, body)) : {};
    const sent: Record<string, string> = { "content-type": "application/json", ...auth, ...headers };
    if (explicit !== undefined && headers[explicit] === "") delete sent[explicit];
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: sent,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T, headers: res.headers };
  }

  async createWallet(amount: string, currency = "BRL", playerId = uuid()): Promise<WalletRef> {
    const res = await this.request<{ id: string }>("POST", "/wallets", {
      playerId,
      initialBalance: { amount, currency },
    });
    if (res.status !== 201) throw new Error(`createWallet failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: res.body.id, playerId };
  }

  submit(body: WagerBody, idempotencyKey?: string, baseUrl?: string) {
    const payload = { providerId: "provider-a", roundId: "round-1", gameId: "fortune-chimp", ...body };
    const key = idempotencyKey ?? `${payload.providerId}:${payload.externalTransactionId}`;
    return this.request<{
      transactionId: string | null;
      status: string;
      balance: { amount: string; currency: string } | null;
      idempotentReplay: boolean;
      failureCode?: string;
    }>("POST", "/wagering/transactions", payload, { "Idempotency-Key": key }, baseUrl);
  }

  wallet(id: string) {
    return this.request<{ balance: { amount: string }; version: number }>("GET", `/wallets/${id}`);
  }

  reconcile(id: string) {
    return this.request<{ consistent: boolean; checkedEntries: number; issues: string[] }>(
      "POST",
      `/wallets/${id}/reconciliation`,
    );
  }

  transactionByExternalId(providerId: string, externalId: string) {
    return this.request<{ status: string; failureCode: string | null; balance: { amount: string } | null }>(
      "GET",
      `/providers/${providerId}/wagering/transactions/${externalId}`,
    );
  }
}

export const newId = uuid;
