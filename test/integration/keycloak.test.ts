import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DataSource } from "typeorm";
import { clientCredentialsToken, realmUrl, TokenCache } from "../../scripts/local-auth";
import { Api, newId } from "../support/api";
import { assertGlobalLedgerInvariant, startDataSource } from "../support/db";
import { Instance, startInstance } from "../support/instances";
import { createIsolatedQueues, deleteQueues, IsolatedQueues, testSqsClient } from "../support/sqs";

let ds: DataSource;
let instance: Instance;
let api: Api;
let queues: IsolatedQueues;
let discovery: { issuer: string; jwks_uri: string; token_endpoint: string };
const tokens = new TokenCache();
const sqs = testSqsClient();

beforeAll(async () => {
  const response = await fetch(`${realmUrl()}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  if (!response?.ok) {
    throw new Error(`Keycloak is not reachable at ${realmUrl()}: start it with \`docker compose up -d keycloak\` (or set KEYCLOAK_URL)`);
  }
  discovery = (await response.json()) as typeof discovery;
  ds = await startDataSource();
  queues = await createIsolatedQueues(sqs, "keycloak");
  instance = await startInstance("keycloak", {
    ...queues.env,
    ENABLE_SQS_CONSUMER: "false",
    AUTH_ISSUER: discovery.issuer,
    AUTH_JWKS_URI: discovery.jwks_uri,
    AUTH_AUDIENCE: "wagering-api",
  });
  api = new Api([instance.url]);
});

afterAll(async () => {
  await instance?.stop();
  if (queues) await deleteQueues(sqs, queues);
  sqs.destroy();
  if (ds) {
    await assertGlobalLedgerInvariant(ds);
    await ds.destroy();
  }
});

const as = async (clientId: string) => ({ authorization: `Bearer ${await tokens.get(clientId)}` });

describe("Keycloak issues the tokens, the service verifies them against its JWKS", () => {
  test("the realm publishes the expected issuer and a wrong client secret gets no token", async () => {
    expect(discovery.issuer).toBe(realmUrl());
    await expect(clientCredentialsToken("provider-a", { secret: "wrong-secret" })).rejects.toThrow("HTTP 401");
  });

  test("allowed and denied operations end to end", async () => {
    const playerId = newId();
    const created = await api.request<{ id: string }>(
      "POST",
      "/wallets",
      { playerId, initialBalance: { amount: "100.00", currency: "BRL" } },
      await as("wallet-platform"),
    );
    expect(created.status).toBe(201);
    const walletId = created.body.id;

    const bet = {
      providerId: "provider-a",
      externalTransactionId: `kc-${newId()}`,
      playerId,
      walletId,
      roundId: "round-1",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "25.00", currency: "BRL" },
    };
    const key = { "Idempotency-Key": `provider-a:${bet.externalTransactionId}` };
    const placed = await api.request<{ transactionId: string; balance: { amount: string } }>(
      "POST",
      "/wagering/transactions",
      bet,
      { ...(await as("provider-a")), ...key },
    );
    expect(placed.status).toBe(201);
    expect(placed.body.balance.amount).toBe("75.00");
    expect((await api.request("POST", "/wagering/transactions", bet, { ...(await as("provider-a")), ...key })).status).toBe(200);

    const impersonation = await api.request("POST", "/wagering/transactions", bet, { ...(await as("provider-b")), ...key });
    expect(impersonation.status).toBe(403);
    expect((await api.request("GET", `/wagering/transactions/${placed.body.transactionId}`, undefined, await as("provider-b"))).status).toBe(404);
    expect((await api.request("GET", `/wagering/transactions/${placed.body.transactionId}`, undefined, await as("provider-a"))).status).toBe(200);
    expect((await api.request("GET", `/wallets/${walletId}`, undefined, await as("provider-a"))).status).toBe(403);
    expect((await api.request("POST", "/wallets", { playerId: newId(), initialBalance: { amount: "1.00", currency: "BRL" } }, await as("provider-a"))).status).toBe(403);
    expect((await fetch(`${instance.url}/metrics`, { headers: await as("metrics-scraper") })).status).toBe(200);
    expect((await fetch(`${instance.url}/metrics`, { headers: await as("finance-ops") })).status).toBe(403);

    const reconciliation = await api.request("POST", `/wallets/${walletId}/reconciliation`, undefined, await as("finance-ops"));
    expect(reconciliation.status).toBe(200);
    expect(reconciliation.body).toMatchObject({ consistent: true, checkedEntries: 2 });
  });

  test("a Keycloak token whose payload was altered is rejected", async () => {
    const [header, payload, signature] = (await tokens.get("provider-b")).split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
    const forged = Buffer.from(JSON.stringify({ ...claims, provider_id: "provider-a" })).toString("base64url");
    const res = await api.request("GET", "/wagering/transactions?requestId=x", undefined, { authorization: `Bearer ${header}.${forged}.${signature}` });
    expect(res.status).toBe(401);
  });
});
