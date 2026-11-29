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
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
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
