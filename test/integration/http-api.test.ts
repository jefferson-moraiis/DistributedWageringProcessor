import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Api, bearerFor, newId } from "../support/api";
import { resetDatabaseOnce } from "../support/db";
import { Instance, startInstance } from "../support/instances";
import { createIsolatedQueues, deleteQueues, IsolatedQueues, testSqsClient } from "../support/sqs";

/** The real service (separate process, real PostgreSQL and SQS) over HTTP. */
let instance: Instance;
let api: Api;
let queues: IsolatedQueues;
const sqs = testSqsClient();

beforeAll(async () => {
  await resetDatabaseOnce();
  queues = await createIsolatedQueues(sqs, "http");
  instance = await startInstance("http-api", queues.env);
  api = new Api([instance.url]);
});

afterAll(async () => {
  await instance?.stop();
  await deleteQueues(sqs, queues);
  sqs.destroy();
});

const bet = (w: { id: string; playerId: string }, amount: string, extra: Record<string, unknown> = {}) => ({
  externalTransactionId: `ext-${newId()}`,
  playerId: w.playerId,
  walletId: w.id,
  kind: "BET",
  money: { amount, currency: "BRL" },
  ...extra,
});

describe("HTTP status contract", () => {
  test("wallet: 201 created, 409 duplicate, 400 invalid money, 404 unknown", async () => {
    const playerId = newId();
    const created = await api.request("POST", "/wallets", { playerId, initialBalance: { amount: "1000.00", currency: "BRL" } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ playerId, balance: { amount: "1000.00", currency: "BRL" }, version: 1 });

    const dup = await api.request("POST", "/wallets", { playerId, initialBalance: { amount: "1.00", currency: "BRL" } });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ error: { code: "WALLET_ALREADY_EXISTS", retryable: false } });

    for (const amount of ["1e3", "10.001", "-1.00", "NaN", "", "Infinity"]) {
      const bad = await api.request("POST", "/wallets", { playerId: newId(), initialBalance: { amount, currency: "BRL" } });
      expect(bad.status).toBe(400);
    }
    expect((await api.request("GET", `/wallets/${newId()}`)).status).toBe(404);
    expect((await api.request("GET", `/wallets/not-a-uuid`)).status).toBe(400);
  });

  test("transactions: 201 / 200 replay / 409 conflict / 422 rejection / 202 pending / 400 invalid", async () => {
    const w = await api.createWallet("100.00");
    const body = bet(w, "25.00");

    const first = await api.submit(body);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      transactionId: expect.any(String),
      status: "PROCESSED",
      balance: { amount: "75.00", currency: "BRL" },
      idempotentReplay: false,
    });

    const replay = await api.submit(body);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });

    const conflict = await api.submit({ ...body, money: { amount: "26.00", currency: "BRL" } });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ error: { code: "IDEMPOTENCY_KEY_CONFLICT" } });

    const broke = await api.submit(bet(w, "500.00"));
    expect(broke.status).toBe(422);
    expect(broke.body).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_FUNDS" });

    const early = await api.submit(bet(w, "5.00", { kind: "REFUND", referenceExternalTransactionId: `later-${newId()}` }));
    expect(early.status).toBe(202);
    expect(early.body).toMatchObject({ status: "PENDING_REFERENCE" });

    const noKey = await api.request("POST", "/wagering/transactions", { providerId: "provider-a", roundId: "r", gameId: "g", ...bet(w, "1.00") });
    expect(noKey.status).toBe(400);
    expect(noKey.body).toMatchObject({ error: { code: "MISSING_IDEMPOTENCY_KEY" } });

    const opening = await api.submit(bet(w, "1.00", { kind: "OPENING" }));
    expect(opening.status).toBe(400);
    expect(opening.body).toMatchObject({ error: { code: "KIND_NOT_ALLOWED" } });

    const refundWithoutRef = await api.submit(bet(w, "1.00", { kind: "REFUND" }));
    expect(refundWithoutRef.status).toBe(400);

    const unknownField = await api.submit(bet(w, "1.00", { surprise: true }));
    expect(unknownField.status).toBe(400);

    const ghost = await api.submit(bet({ id: newId(), playerId: newId() }, "1.00"));
    expect(ghost.status).toBe(422);
    expect(ghost.body).toMatchObject({ transactionId: null, failureCode: "WALLET_NOT_FOUND" });
  });

  test("queries: by id, by provider id, ledger pages and reconciliation", async () => {
    const w = await api.createWallet("50.00");
    const body = bet(w, "10.00");
    const tx = await api.submit(body);
    const byId = await api.request("GET", `/wagering/transactions/${tx.body.transactionId}`);
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ kind: "BET", status: "PROCESSED", money: { amount: "10.00", currency: "BRL" } });
    const byExternal = await api.transactionByExternalId("provider-a", body.externalTransactionId);
    expect(byExternal.body).toMatchObject({ status: "PROCESSED", balance: { amount: "40.00" } });
    expect((await api.request("GET", `/providers/provider-a/wagering/transactions/nope`)).status).toBe(404);
    // A4-F07: the same identifier limits as the POST, so a malformed id is a 400, not a lookup.
    const asProviderA = await bearerFor({ provider: "provider-a" });
    expect((await api.request("GET", `/providers/${"p".repeat(65)}/wagering/transactions/x`, undefined, asProviderA)).status).toBe(400);
    expect((await api.request("GET", `/providers/provider-a/wagering/transactions/${"e".repeat(129)}`)).status).toBe(400);

    const page1 = await api.request<{ items: { walletVersion: number }[]; nextCursor: string | null }>(
      "GET",
      `/wallets/${w.id}/ledger?limit=1`,
    );
    expect(page1.body.items.map((i) => i.walletVersion)).toEqual([1]);
    const page2 = await api.request<{ items: { walletVersion: number }[]; nextCursor: string | null }>(
      "GET",
      `/wallets/${w.id}/ledger?limit=1&cursor=${page1.body.nextCursor}`,
    );
    expect(page2.body.items.map((i) => i.walletVersion)).toEqual([2]);
    expect(page2.body.nextCursor).toBeNull();
    expect((await api.request("GET", `/wallets/${w.id}/ledger?cursor=bogus`)).status).toBe(400);

    const rec = await api.reconcile(w.id);
    expect(rec.status).toBe(200);
    expect(rec.body).toMatchObject({ consistent: true, checkedEntries: 2 });
  });
});

describe("request tracking (X-Request-Id)", () => {
  const submitWithHeaders = (w: { id: string; playerId: string }, headers: Record<string, string>) =>
    api.request(
      "POST",
      "/wagering/transactions",
      { providerId: "provider-a", roundId: "r", gameId: "g", ...bet(w, "1.00") },
      { "Idempotency-Key": `provider-a:req-${newId()}`, ...headers },
    );

  test("a valid X-Request-Id is kept, echoed and stored; the transaction is findable by it", async () => {
    const w = await api.createWallet("10.00");
    const requestId = `req-${newId()}`;
    const res = await submitWithHeaders(w, { "X-Request-Id": requestId });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-request-id")).toBe(requestId);
    expect(res.headers.get("x-correlation-id")).toBe(requestId);

    const found = await api.request<{ items: { transactionId: string; status: string; requestId: string }[] }>(
      "GET",
      `/wagering/transactions?requestId=${requestId}`,
    );
    expect(found.status).toBe(200);
    expect(found.body.items).toEqual([expect.objectContaining({ transactionId: res.body.transactionId, status: "PROCESSED", requestId })]);
    const byId = await api.request("GET", `/wagering/transactions/${res.body.transactionId}`);
    expect(byId.body).toMatchObject({ requestId });
  });

  test("absent or invalid X-Request-Id is replaced by a generated one; error bodies carry it", async () => {
    const w = await api.createWallet("10.00");
    const generated = await submitWithHeaders(w, {});
    expect(generated.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const invalid = await submitWithHeaders(w, { "X-Request-Id": "has spaces in it" });
    expect(invalid.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);

    const bad = await api.request("POST", "/wallets", { playerId: "nope" }, { "X-Request-Id": "req-for-support-ticket" });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ requestId: "req-for-support-ticket", correlationId: "req-for-support-ticket" });

    expect((await api.request("GET", "/wagering/transactions")).status).toBe(400);
    const none = await api.request<{ items: unknown[] }>("GET", `/wagering/transactions?requestId=never-seen-${newId()}`);
    expect(none.body.items).toEqual([]);
  });
});

describe("operations", () => {
  test("health checks are open and separate", async () => {
    const live = await api.request("GET", "/health/live");
    expect(live.status).toBe(200);
    const ready = await api.request("GET", "/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ status: "ready", checks: { postgres: { status: "up" }, sqs: { status: "up" } } });
  });

  test("API reference: OpenAPI document and Scalar UI are served", async () => {
    const spec = await api.request<{ openapi: string; paths: Record<string, unknown> }>("GET", "/openapi.json");
    expect(spec.status).toBe(200);
    expect(spec.body.openapi).toBe("3.1.0");
    expect(Object.keys(spec.body.paths)).toEqual(
      expect.arrayContaining(["/wallets", "/wagering/transactions", "/wallets/{walletId}/reconciliation", "/health/ready"]),
    );
    const docs = await fetch(`${instance.url}/docs`);
    expect(docs.status).toBe(200);
    const html = await docs.text();
    expect(html).toContain("@scalar/api-reference@1.78.1");
    expect(html).toContain("/openapi.json");
  });

  test("metrics are exposed in Prometheus format, and a replay moves the duplicate counter", async () => {
    // Its own stimulus (TST-01): passes alone, not only after other tests produced traffic.
    const w = await api.createWallet("10.00");
    const body = bet(w, "1.00");
    expect((await api.submit(body)).status).toBe(201);
    const before = await instance.metric("wagering_duplicates_total", { layer: "idempotency_key" });
    expect((await api.submit(body)).status).toBe(200);
    expect(await instance.metric("wagering_duplicates_total", { layer: "idempotency_key" })).toBe(before + 1);

    const text = await (await fetch(`${instance.url}/metrics`, { headers: await bearerFor({ service: "metrics-scraper" }) })).text();
    for (const name of [
      "wagering_transactions_total",
      "wagering_duplicates_total",
      "wagering_processing_duration_seconds",
      "wagering_outbox_pending",
      "wagering_outbox_lag_seconds",
    ]) {
      expect(text).toContain(name);
    }
  });

  test("logs are JSON with request and correlation ids and carry no monetary values", async () => {
    const correlationId = `corr-${newId()}`;
    const requestId = `req-${newId()}`;
    const w = await api.createWallet("77.77");
    await api.request(
      "POST",
      "/wagering/transactions",
      { providerId: "provider-a", roundId: "r", gameId: "g", ...bet(w, "12.34", { externalTransactionId: `log-${newId()}` }) },
      { "Idempotency-Key": `provider-a:log-check-${newId()}`, "X-Correlation-Id": correlationId, "X-Request-Id": requestId },
    );
    await Bun.sleep(200);
    const lines = readFileSync(instance.logFile, "utf8").trim().split("\n");
    const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const mine = records.filter((r) => r.requestId === requestId);
    // The decision and the access log line, both joined by the requestId.
    expect(mine.map((r) => r.msg)).toEqual(expect.arrayContaining(["wager transaction decided", "http request"]));
    expect(mine.every((r) => r.correlationId === correlationId)).toBe(true);
    expect(mine.some((r) => r.walletId === w.id && r.providerId === "provider-a" && r.transactionId)).toBe(true);
    const raw = lines.join("\n");
    // As JSON string values (timestamps like "12:00:12.345Z" would match a bare substring).
    expect(raw).not.toContain('"77.77"');
    expect(raw).not.toContain('"12.34"');
    expect(raw).not.toContain('"amount"');
  });
});
