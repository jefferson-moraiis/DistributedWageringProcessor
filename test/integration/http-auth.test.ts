import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DataSource } from "typeorm";
import { Api, newId, WalletRef } from "../support/api";
import { assertGlobalLedgerInvariant, startDataSource } from "../support/db";
import { newSigningKey, TestIdentityProvider, testIdentityProvider } from "../support/identity";
import { Instance, startInstance, waitFor } from "../support/instances";
import { createIsolatedQueues, deleteQueues, IsolatedQueues, sendWagerMessage, testSqsClient } from "../support/sqs";

let idp: TestIdentityProvider;
let instance: Instance;
let api: Api;
let queues: IsolatedQueues;
let ds: DataSource;
const sqs = testSqsClient();

beforeAll(async () => {
  ds = await startDataSource();
  idp = await testIdentityProvider();
  queues = await createIsolatedQueues(sqs, "http-auth");
  instance = await startInstance("http-auth", queues.env);
  api = new Api([instance.url]);
});

afterAll(async () => {
  await instance?.stop();
  await deleteQueues(sqs, queues);
  sqs.destroy();
  await assertGlobalLedgerInvariant(ds);
  await ds.destroy();
});

const as = (token: string) => ({ authorization: `Bearer ${token}` });
const anonymous = { authorization: "" };

function betBody(w: WalletRef, providerId = "provider-a", externalTransactionId = `bet-${newId()}`) {
  return {
    providerId,
    externalTransactionId,
    playerId: w.playerId,
    walletId: w.id,
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount: "10.00", currency: "BRL" },
  };
}

const submitAs = (token: string, body: ReturnType<typeof betBody>, key = `${body.providerId}:${body.externalTransactionId}`) =>
  api.request<Record<string, unknown>>("POST", "/wagering/transactions", body, { ...as(token), "Idempotency-Key": key });

describe("open endpoints", () => {
  test("health, OpenAPI and the API reference need no token", async () => {
    for (const path of ["/health/live", "/health/ready", "/openapi.json"]) {
      expect((await api.request("GET", path, undefined, anonymous)).status).toBe(200);
    }
    expect((await fetch(`${instance.url}/docs`)).status).toBe(200);
  });
});

describe("authentication", () => {
  test("no token, or a token that does not verify, is 401 with a Bearer challenge and nothing is written", async () => {
    const w = await api.createWallet("100.00");
    const body = betBody(w);
    const now = Math.floor(Date.now() / 1000);
    const forger = await newSigningKey(idp.signingKey.kid);
    const cases: Record<string, Record<string, string>> = {
      missing: anonymous,
      notBearer: { authorization: "Basic cHJvdmlkZXItYTpzZWNyZXQ=" },
      malformed: as("not-a-jwt"),
      badSignature: as(await idp.sign({ clientId: "provider-a", providerId: "provider-a", scopes: ["wagering:submit"], key: forger })),
      expired: as(await idp.provider("provider-a", { issuedAtSeconds: now - 900, expiresInSeconds: 300 })),
      notYetValid: as(await idp.provider("provider-a", { notBeforeSeconds: 300 })),
      wrongIssuer: as(await idp.provider("provider-a", { claims: { iss: "http://127.0.0.1:9/realms/other" } })),
      wrongAudience: as(await idp.provider("provider-a", { claims: { aud: "another-api" } })),
      idToken: as(await idp.provider("provider-a", { claims: { typ: "ID" } })),
    };
    for (const [name, headers] of Object.entries(cases)) {
      const res = await api.request("POST", "/wagering/transactions", body, { ...headers, "Idempotency-Key": `provider-a:${body.externalTransactionId}` });
      expect({ name, status: res.status }).toEqual({ name, status: 401 });
      expect(res.headers.get("www-authenticate")).toStartWith('Bearer realm="wagering-api"');
      expect(res.body).toMatchObject({ error: { retryable: false } });
    }
    const rows = await ds.query(`SELECT 1 FROM wager_transactions WHERE external_transaction_id = $1`, [body.externalTransactionId]);
    expect(rows).toHaveLength(0);
  });

  test("a valid token without the route's permission is 403 insufficient_scope", async () => {
    const res = await api.request("GET", "/metrics", undefined, as(await idp.provider("provider-a")));
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="wagering-api", error="insufficient_scope", scope="metrics:read"');
  });
});

describe("access matrix", () => {
  test("each actor reaches exactly its operations", async () => {
    const platform = await idp.service("wallet-platform");
    const finance = await idp.service("finance-ops");
    const scraper = await idp.service("metrics-scraper");
    const providerA = await idp.provider("provider-a");
    const playerId = newId();
    const walletBody = { playerId, initialBalance: { amount: "50.00", currency: "BRL" } };

    expect((await api.request("POST", "/wallets", walletBody, as(providerA))).status).toBe(403);
    expect((await api.request("POST", "/wallets", walletBody, as(finance))).status).toBe(403);
    const created = await api.request<{ id: string }>("POST", "/wallets", walletBody, as(platform));
    expect(created.status).toBe(201);
    const w = { id: created.body.id, playerId };

    const fundOnly = await idp.sign({ clientId: "onboarding", scopes: ["wallets:create"] });
    expect((await api.request("POST", "/wallets", { playerId: newId(), initialBalance: { amount: "1.00", currency: "BRL" } }, as(fundOnly))).status).toBe(403);
    expect((await api.request("POST", "/wallets", { playerId: newId(), initialBalance: { amount: "0.00", currency: "BRL" } }, as(fundOnly))).status).toBe(201);

    for (const path of [`/wallets/${w.id}`, `/wallets/${w.id}/ledger`]) {
      expect((await api.request("GET", path, undefined, as(providerA))).status).toBe(403);
      expect((await api.request("GET", path, undefined, as(platform))).status).toBe(200);
      expect((await api.request("GET", path, undefined, as(finance))).status).toBe(200);
    }
    const reconcile = `/wallets/${w.id}/reconciliation`;
    expect((await api.request("POST", reconcile, undefined, as(platform))).status).toBe(403);
    expect((await api.request("POST", reconcile, undefined, as(providerA))).status).toBe(403);
    expect((await api.request("POST", reconcile, undefined, as(finance))).status).toBe(200);

    const body = betBody(w);
    expect((await submitAs(platform, body)).status).toBe(403);
    expect((await submitAs(finance, body)).status).toBe(403);
    const placed = await submitAs(providerA, body);
    expect(placed.status).toBe(201);
    const byId = `/wagering/transactions/${placed.body.transactionId}`;
    expect((await api.request("GET", byId, undefined, as(providerA))).status).toBe(200);
    expect((await api.request("GET", byId, undefined, as(finance))).status).toBe(200);
    expect((await api.request("GET", byId, undefined, as(platform))).status).toBe(403);
    expect((await fetch(`${instance.url}/metrics`, { headers: as(scraper) })).status).toBe(200);
  });
});

describe("providers are isolated from each other", () => {
  test("a provider cannot submit as another provider; nothing is recorded", async () => {
    const w = await api.createWallet("100.00");
    const body = betBody(w, "provider-a");
    const res = await submitAs(await idp.provider("provider-b"), body);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "PROVIDER_MISMATCH" } });
    expect(await ds.query(`SELECT 1 FROM wager_transactions WHERE external_transaction_id = $1`, [body.externalTransactionId])).toHaveLength(0);
    expect((await api.wallet(w.id)).body.balance.amount).toBe("100.00");
  });

  test("knowing another provider's transaction id or external id gives nothing", async () => {
    const w = await api.createWallet("100.00");
    const body = betBody(w, "provider-a");
    const placed = await submitAs(await idp.provider("provider-a"), body);
    const providerB = await idp.provider("provider-b");
    const byId = await api.request("GET", `/wagering/transactions/${placed.body.transactionId}`, undefined, as(providerB));
    expect(byId.status).toBe(404);
    expect(byId.body).toMatchObject({ error: { code: "TRANSACTION_NOT_FOUND" } });
    const byExternal = await api.request("GET", `/providers/provider-a/wagering/transactions/${body.externalTransactionId}`, undefined, as(providerB));
    expect(byExternal.status).toBe(403);
    const requestId = placed.headers.get("x-request-id")!;
    const byRequest = await api.request<{ items: unknown[] }>("GET", `/wagering/transactions?requestId=${requestId}`, undefined, as(providerB));
    expect(byRequest.body.items).toEqual([]);
    const own = await api.request<{ items: unknown[] }>("GET", `/wagering/transactions?requestId=${requestId}`, undefined, as(await idp.provider("provider-a")));
    expect(own.body.items).toHaveLength(1);
  });
});

describe("idempotent replay is authorized first", () => {
  test("the owner replays; other identities get no replay and learn nothing about the result", async () => {
    const w = await api.createWallet("100.00");
    const body = betBody(w, "provider-a");
    const key = `provider-a:${body.externalTransactionId}`;
    const providerA = await idp.provider("provider-a");
    const first = await submitAs(providerA, body, key);
    expect(first.status).toBe(201);

    const replay = await submitAs(providerA, body, key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });

    const providerB = await idp.provider("provider-b");
    const sameBody = await submitAs(providerB, body, key);
    expect(sameBody.status).toBe(403);
    expect(sameBody.body).not.toHaveProperty("transactionId");

    const ownBodySameKey = await submitAs(providerB, { ...body, providerId: "provider-b" }, key);
    expect(ownBodySameKey.status).toBe(409);
    expect(ownBodySameKey.body).toMatchObject({ error: { code: "IDEMPOTENCY_KEY_CONFLICT" } });
    expect(JSON.stringify(ownBodySameKey.body)).not.toContain(String(first.body.transactionId));
    expect(JSON.stringify(ownBodySameKey.body)).not.toContain("90.00");

    expect((await submitAs(await idp.service("wallet-platform"), body, key)).status).toBe(403);
    expect((await api.wallet(w.id)).body.balance.amount).toBe("90.00");
  });
});

describe("the queue is an internal channel: no token, same domain rules", () => {
  test("a message is processed without a token while HTTP requires one, and provider identity still scopes references", async () => {
    const w = await api.createWallet("100.00");
    const bet = betBody(w, "provider-a");
    expect((await submitAs(await idp.provider("provider-a"), bet)).status).toBe(201);
    const refundId = `refund-${newId()}`;
    await sendWagerMessage(sqs, queues.urls.wager, {
      messageId: `msg-${newId()}`,
      walletId: w.id,
      data: {
        ...bet,
        providerId: "provider-b",
        externalTransactionId: refundId,
        idempotencyKey: `provider-b:${refundId}`,
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      },
    });
    const ownBetId = `sqs-bet-${newId()}`;
    await sendWagerMessage(sqs, queues.urls.wager, {
      messageId: `msg-${newId()}`,
      walletId: w.id,
      data: { ...bet, externalTransactionId: ownBetId, idempotencyKey: `provider-a:${ownBetId}`, money: { amount: "5.00", currency: "BRL" } },
    });
    await waitFor(async () => (await api.wallet(w.id)).body.balance.amount === "85.00", 15_000, "queued bet applied");
    const refund = await api.transactionByExternalId("provider-b", refundId);
    expect(refund.body.status).toBe("PENDING_REFERENCE");
  });
});

describe("identity provider outage", () => {
  test("no keys: 503 AUTH_UNAVAILABLE with Retry-After, never accepted; health stays up; recovers when keys are back", async () => {
    const outage = await TestIdentityProvider.start();
    outage.setAvailable(false);
    const isolated = await startInstance("http-auth-outage", { ...queues.env, ...outage.env(), ENABLE_SQS_CONSUMER: "false" });
    try {
      const outageApi = new Api([isolated.url]);
      const audit = async () => outageApi.request("GET", "/wagering/transactions?requestId=outage", undefined, as(await outage.service("finance-ops")));
      const res = await audit();
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(res.body).toMatchObject({ error: { code: "AUTH_UNAVAILABLE", retryable: true } });
      expect(JSON.stringify(res.body)).not.toContain("127.0.0.1");
      expect((await outageApi.request("GET", "/health/ready", undefined, anonymous)).status).toBe(200);
      outage.setAvailable(true);
      await waitFor(async () => (await audit()).status === 200, 5_000, "keys fetched again");
    } finally {
      await isolated.stop();
    }
  });

  test("tokens, client secrets and Authorization headers never reach the logs", async () => {
    const token = await idp.provider("provider-a");
    await api.request("GET", "/wagering/transactions?requestId=x", undefined, as(token));
    await fetch(`${instance.url}/metrics`, { headers: as(token) });
    const text = readFileSync(instance.logFile, "utf8");
    expect(text).not.toContain(token.split(".")[2]!);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    expect(text).not.toMatch(/bearer\s+[A-Za-z0-9._~+/-]{10,}/i);
    expect(text).toContain('"reason":"insufficient_scope"');
  });
});
