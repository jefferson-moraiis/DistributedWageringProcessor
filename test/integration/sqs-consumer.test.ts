import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { SubmitWagerTransactionUseCase } from "../../src/application/wagering/submit-wager-transaction";
import { ReferenceRetryPolicy } from "../../src/domain/wagering/reference-retry-policy";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { SqsWagerConsumer } from "../../src/interface/sqs/wager-consumer";
import { assertGlobalLedgerInvariant, testDataSource, walletSnapshot } from "../support/db";
import { TEST_ENV } from "../support/env";
import { failingUnitOfWork, Harness, metricValue, openWallet, startHarness, uuid, wager, WalletHandle } from "../support/harness";
import { waitFor } from "../support/instances";
import {
  approximateCounts,
  createIsolatedQueues,
  deleteQueues,
  drain,
  IsolatedQueues,
  sendRaw,
  sendWagerMessage,
  testSqsClient,
} from "../support/sqs";
import { TcpProxy } from "../support/tcp-proxy";

/**
 * The real consumer against a real SQS emulator and PostgreSQL. Each test
 * gets its own queues; MAX_ATTEMPTS = 3 so the retry budget is reached fast.
 */
const MAX_ATTEMPTS = 3;
let h: Harness;
let sqs: SQSClient;
const cleanup: (() => Promise<unknown> | unknown)[] = [];

beforeAll(async () => {
  h = await startHarness();
  sqs = testSqsClient();
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

afterAll(async () => {
  await assertGlobalLedgerInvariant(h.ds);
  await h.close();
  sqs.destroy();
});

const quietLogger = () => new JsonLogger({ service: "consumer-test" }, "error", () => undefined);

function consumerFor(
  queues: IsolatedQueues,
  overrides: { submit?: SubmitWagerTransactionUseCase; app?: Harness["app"]; consumerName?: string; maxAttempts?: number } = {},
) {
  const app = overrides.app ?? h.app;
  return new SqsWagerConsumer(sqs, overrides.submit ?? app.submitWager, app.recordWagerFailure, h.metrics, quietLogger(), {
    queueUrl: queues.urls.wager,
    dlqUrl: queues.urls.dlq,
    consumerName: overrides.consumerName ?? `consumer-${uuid()}`,
    waitTimeSeconds: 1,
    visibilityTimeoutSeconds: 5,
    batchSize: 10,
    maxAttempts: overrides.maxAttempts ?? MAX_ATTEMPTS,
    retryBaseSeconds: 1,
    retryMaxSeconds: 2,
    shutdownTimeoutMs: 5_000,
  });
}

async function isolatedQueues(label: string): Promise<IsolatedQueues> {
  const queues = await createIsolatedQueues(sqs, label, MAX_ATTEMPTS, 5);
  cleanup.push(() => deleteQueues(sqs, queues));
  return queues;
}

function running(consumer: SqsWagerConsumer): SqsWagerConsumer {
  consumer.start();
  cleanup.push(() => consumer.stop());
  return consumer;
}

function betData(w: WalletHandle, amount: string, extra: Record<string, unknown> = {}) {
  const externalTransactionId = `ext-${uuid()}`;
  return {
    providerId: "provider-a",
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    playerId: w.playerId,
    walletId: w.id,
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount, currency: "BRL" },
    ...extra,
  };
}

const queueEmpty = (url: string) => async () => {
  const c = await approximateCounts(sqs, url);
  return c.visible === 0 && c.inFlight === 0;
};

describe("SQS consumer", () => {
  test("processes a message through the shared use case and acks it after commit", async () => {
    const q = await isolatedQueues("ack");
    const w = await openWallet(h.app, "100.00");
    const consumerName = `consumer-${uuid()}`;
    running(consumerFor(q, { consumerName }));
    const messageId = `msg-${uuid()}`;
    await sendWagerMessage(sqs, q.urls.wager, { messageId, walletId: w.id, data: betData(w, "25.00") });

    await waitFor(async () => (await walletSnapshot(h.ds, w.id)).balance === "75.00", 15_000, "bet applied");
    await waitFor(queueEmpty(q.urls.wager), 15_000, "message acked");
    const inbox = await h.ds.query(`SELECT 1 FROM inbox_messages WHERE consumer_name = $1 AND message_id = $2`, [consumerName, messageId]);
    expect(inbox).toHaveLength(1);
  });

  test("requestId: the producer's when sent, else the messageId; stored on the row and carried by the events", async () => {
    const q = await isolatedQueues("request-id");
    const w = await openWallet(h.app, "100.00");
    running(consumerFor(q));
    const withId = betData(w, "1.00");
    const withoutId = betData(w, "2.00");
    const producerRequestId = `producer-req-${uuid()}`;
    const plainMessageId = `msg-${uuid()}`;
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data: withId, requestId: producerRequestId });
    await sendWagerMessage(sqs, q.urls.wager, { messageId: plainMessageId, walletId: w.id, data: withoutId });
    await waitFor(queueEmpty(q.urls.wager), 15_000, "messages acked");

    const rows: { request_id: string; events: string[] }[] = await h.ds.query(
      `SELECT t.request_id,
              array(SELECT DISTINCT o.payload->>'requestId' FROM outbox_messages o
                     WHERE o.payload->'data'->>'transactionId' = t.id::text) AS events
         FROM wager_transactions t WHERE t.idempotency_key = ANY($1) ORDER BY t.amount`,
      [[withId.idempotencyKey, withoutId.idempotencyKey]],
    );
    expect(rows).toEqual([
      { request_id: producerRequestId, events: [producerRequestId] },
      { request_id: plainMessageId, events: [plainMessageId] },
    ]);
  });

  test("MSG-01: the same message resent with an equivalent amount (2.5 / 2.50) is a duplicate, not a DLQ case", async () => {
    const q = await isolatedQueues("msg-01");
    const w = await openWallet(h.app, "10.00");
    const messageId = `msg-${uuid()}`;
    const data = betData(w, "2.5");
    running(consumerFor(q));
    await sendWagerMessage(sqs, q.urls.wager, { messageId, walletId: w.id, data, deduplicationId: `${messageId}-a` });
    await waitFor(queueEmpty(q.urls.wager), 15_000, "first acked");
    await sendWagerMessage(sqs, q.urls.wager, {
      messageId,
      walletId: w.id,
      data: { ...data, money: { amount: "2.50", currency: "BRL" } },
      deduplicationId: `${messageId}-b`,
    });
    await waitFor(queueEmpty(q.urls.wager), 15_000, "second acked");
    expect(await drain(sqs, q.urls.dlq, 1)).toHaveLength(0);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "7.50", debits: 1 });
  });

  test("SOL-03: a stop that hits its deadline says so, and leaves the message to SQS instead of acking late", async () => {
    const q = await isolatedQueues("stop-deadline");
    const w = await openWallet(h.app, "10.00");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const blocking = {
      execute: async (cmd: Parameters<SubmitWagerTransactionUseCase["execute"]>[0], ctx: Parameters<SubmitWagerTransactionUseCase["execute"]>[1]) => {
        entered();
        await gate;
        return h.app.submitWager.execute(cmd, ctx);
      },
    };
    const lines: string[] = [];
    const consumer = new SqsWagerConsumer(sqs, blocking, h.app.recordWagerFailure, h.metrics, new JsonLogger({}, "info", (l) => lines.push(l)), {
      queueUrl: q.urls.wager,
      dlqUrl: q.urls.dlq,
      consumerName: `consumer-${uuid()}`,
      waitTimeSeconds: 1,
      visibilityTimeoutSeconds: 5,
      batchSize: 10,
      maxAttempts: MAX_ATTEMPTS,
      retryBaseSeconds: 1,
      retryMaxSeconds: 2,
      shutdownTimeoutMs: 300,
    });
    consumer.start();
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data: betData(w, "1.00") });
    await inside;
    const started = performance.now();
    await consumer.stop();
    expect(performance.now() - started).toBeLessThan(2_000);
    const stopped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r.msg === "sqs consumer stopped");
    expect(stopped).toMatchObject({ timedOut: true, abandoned: 1 });

    // The handler finishes after the deadline: it commits, but does not touch the broker any more.
    release();
    await waitFor(async () => (await walletSnapshot(h.ds, w.id)).debits === 1, 10_000, "late commit");
    await Bun.sleep(300);
    const counts = await approximateCounts(sqs, q.urls.wager);
    expect(counts.visible + counts.inFlight).toBe(1);
    // A new consumer gets the redelivery, which the inbox absorbs: still one debit.
    running(consumerFor(q));
    await waitFor(queueEmpty(q.urls.wager), 20_000, "redelivery acked");
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "9.00", debits: 1 });
  });

  test("redelivery of the same message is absorbed by the inbox (one debit)", async () => {
    const q = await isolatedQueues("redelivery");
    const w = await openWallet(h.app, "100.00");
    const data = betData(w, "10.00");
    const messageId = `msg-${uuid()}`;
    const before = await metricValue(h.metrics, "wagering_duplicates_total", { layer: "inbox" });
    // Different deduplication ids defeat the broker's FIFO dedup on purpose:
    // the database is the guarantee, not the broker.
    for (let i = 0; i < 3; i++) {
      await sendWagerMessage(sqs, q.urls.wager, { messageId, walletId: w.id, data, deduplicationId: `${messageId}-${i}` });
    }
    running(consumerFor(q));

    await waitFor(queueEmpty(q.urls.wager), 20_000, "all deliveries acked");
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "90.00", debits: 1 });
    expect(await metricValue(h.metrics, "wagering_duplicates_total", { layer: "inbox" })).toBe(before + 2);
  });

  test("the same operation under two message ids is still applied once (idempotency key)", async () => {
    const q = await isolatedQueues("two-ids");
    const w = await openWallet(h.app, "100.00");
    const data = betData(w, "10.00");
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data });
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data });
    running(consumerFor(q));
    await waitFor(queueEmpty(q.urls.wager), 20_000, "both acked");
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "90.00", debits: 1 });
  });

  test("business rejections are terminal: acked, not retried, not dead-lettered", async () => {
    const q = await isolatedQueues("business");
    const w = await openWallet(h.app, "5.00");
    const data = betData(w, "50.00");
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data });
    running(consumerFor(q));
    await waitFor(queueEmpty(q.urls.wager), 15_000, "rejection acked");
    const [tx] = await h.ds.query(`SELECT status, failure_code FROM wager_transactions WHERE idempotency_key = $1`, [data.idempotencyKey]);
    expect(tx).toEqual({ status: "REJECTED", failure_code: "INSUFFICIENT_FUNDS" });
    expect(await drain(sqs, q.urls.dlq, 1)).toHaveLength(0);
  });

  test("permanent failures go straight to the DLQ with a reason", async () => {
    const q = await isolatedQueues("permanent");
    const w = await openWallet(h.app, "100.00");
    const conflicting = betData(w, "10.00");
    // Already submitted over HTTP with 10.00; the queue now carries the same key with 99.00.
    await h.app.submitWager.execute(wager(w, "BET", "10.00", { externalTransactionId: conflicting.externalTransactionId }), {
      source: "http",
      requestId: uuid(),
      correlationId: uuid(),
    });

    await sendRaw(sqs, q.urls.wager, "{not json", "g-1", `d-${uuid()}`);
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data: betData(w, "10.00", { kind: "OPENING" }) });
    await sendWagerMessage(sqs, q.urls.wager, {
      messageId: `msg-${uuid()}`,
      walletId: w.id,
      data: { ...conflicting, money: { amount: "99.00", currency: "BRL" } },
    });
    running(consumerFor(q));

    await waitFor(queueEmpty(q.urls.wager), 20_000, "source queue emptied");
    const parked = await drain(sqs, q.urls.dlq);
    const reasons = parked.map((m) => m.MessageAttributes?.reason?.StringValue).sort();
    expect(reasons).toEqual(["IDEMPOTENCY_KEY_CONFLICT", "INVALID_MESSAGE", "INVALID_MESSAGE"]);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "90.00", debits: 1 });
  });

  test("transient failures are retried with backoff; exhausted retries go to the DLQ and are recorded FAILED", async () => {
    const q = await isolatedQueues("exhausted");
    const w = await openWallet(h.app, "100.00");
    const data = betData(w, "10.00");
    const alwaysFailing = new SubmitWagerTransactionUseCase({
      uow: failingUnitOfWork(h.app.uow, "outbox.enqueue", new Error("simulated outage")),
      clock: h.app.clock,
      ids: h.app.ids,
      intake: h.app.intake,
      retryPolicy: new ReferenceRetryPolicy(ReferenceRetryPolicy.defaults),
      decider: h.app.decider,
      metrics: h.metrics,
      logger: quietLogger(),
    });
    const retriesBefore = await metricValue(h.metrics, "wagering_sqs_messages_total", { outcome: "retry_scheduled" });
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data });
    running(consumerFor(q, { submit: alwaysFailing }));

    await waitFor(queueEmpty(q.urls.wager), 40_000, "message dead-lettered");
    const [parked] = await drain(sqs, q.urls.dlq);
    expect(parked?.MessageAttributes?.reason?.StringValue).toBe("RETRIES_EXHAUSTED");
    expect(await metricValue(h.metrics, "wagering_sqs_messages_total", { outcome: "retry_scheduled" })).toBe(
      retriesBefore + MAX_ATTEMPTS - 1,
    );

    const [tx] = await h.ds.query(`SELECT status, failure_code FROM wager_transactions WHERE idempotency_key = $1`, [data.idempotencyKey]);
    expect(tx).toEqual({ status: "FAILED", failure_code: "PROCESSING_RETRIES_EXHAUSTED" });
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00", debits: 0 });
  });

  test("PostgreSQL outage: messages wait in the queue and are applied once the database is back", async () => {
    const q = await isolatedQueues("db-down");
    const w = await openWallet(h.app, "100.00");
    const target = new URL(TEST_ENV.databaseUrl);
    const proxy = new TcpProxy(target.hostname, Number(target.port || 5432)).start();
    cleanup.push(() => proxy.stop());
    const proxied = new URL(TEST_ENV.databaseUrl);
    proxied.hostname = "127.0.0.1";
    proxied.port = String(proxy.port);
    const ds = testDataSource({ url: proxied.toString(), poolSize: 4 });
    await ds.initialize();
    cleanup.push(() => ds.destroy().catch(() => undefined));
    const viaProxy = await startHarness({ ds });

    proxy.cut();
    const data = betData(w, "15.00");
    await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data });
    // More attempts than the outage lasts, so the message is not dead-lettered.
    running(consumerFor(q, { app: viaProxy.app, maxAttempts: 20 }));

    await Bun.sleep(3_000);
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00" });
    proxy.restore();

    await waitFor(async () => (await walletSnapshot(h.ds, w.id)).balance === "85.00", 30_000, "applied after recovery");
    await waitFor(queueEmpty(q.urls.wager), 15_000, "acked after recovery");
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ debits: 1 });
    expect(await drain(sqs, q.urls.dlq, 1)).toHaveLength(0);
  });

  test("on shutdown, received but unstarted messages are returned to the queue", async () => {
    const q = await isolatedQueues("shutdown");
    const w = await openWallet(h.app, "100.00");
    for (let i = 0; i < 3; i++) {
      await sendWagerMessage(sqs, q.urls.wager, { messageId: `msg-${uuid()}`, walletId: w.id, data: betData(w, "1.00") });
    }
    const received = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: q.urls.wager,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 2,
        VisibilityTimeout: 60,
        MessageSystemAttributeNames: ["All"],
      }),
    );
    expect(received.Messages?.length).toBeGreaterThan(0);
    // A consumer that is not running (as after SIGTERM) releases instead of processing.
    await consumerFor(q).handleBatch(received.Messages ?? []);
    await waitFor(async () => (await approximateCounts(sqs, q.urls.wager)).visible === 3, 10_000, "visibility reset");
    expect(await walletSnapshot(h.ds, w.id)).toMatchObject({ balance: "100.00" });
    await drain(sqs, q.urls.wager);
  });
});
