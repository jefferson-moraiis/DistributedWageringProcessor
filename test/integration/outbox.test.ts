import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQSClient } from "@aws-sdk/client-sqs";
import { EventPublisher, PublishResult } from "../../src/application/ports";
import { OutboxMessage } from "../../src/domain/messaging/outbox-message";
import { SqsEventPublisher } from "../../src/infrastructure/messaging/sqs-event-publisher";
import { JsonLogger } from "../../src/infrastructure/observability/logger";
import { PgOutboxStore } from "../../src/infrastructure/persistence/background-stores";
import { SystemClock } from "../../src/infrastructure/system";
import { OutboxPublisherWorker } from "../../src/infrastructure/workers/outbox-publisher";
import { Harness, startHarness, uuid } from "../support/harness";
import { createIsolatedQueues, deleteQueues, drain, IsolatedQueues, testSqsClient } from "../support/sqs";

/**
 * Outbox relay with real PostgreSQL and SQS: concurrent publishers, a
 * publisher that dies holding a lease, and a broker outage.
 */
let h: Harness;
let sqs: SQSClient;
let queues: IsolatedQueues;
let store: PgOutboxStore;

beforeAll(async () => {
  h = await startHarness();
  sqs = testSqsClient();
  queues = await createIsolatedQueues(sqs, "outbox");
  store = new PgOutboxStore(h.ds);
  // Earlier suites leave unpublished events behind; publish them first so
  // every assertion below is about rows this file created.
  await new OutboxPublisherWorker(store, new SqsEventPublisher(sqs, queues.urls.events), new SystemClock(), h.metrics, quiet(), {
    instanceId: "drain",
    batchSize: 500,
    leaseMs: 5_000,
    pollIntervalMs: 50,
    backoff: { baseDelayMs: 100, maxDelayMs: 500 },
  }).publishBatch();
  await drain(sqs, queues.urls.events, 1);
});

afterAll(async () => {
  await deleteQueues(sqs, queues);
  sqs.destroy();
  await h.close();
});

function quiet() {
  return new JsonLogger({}, "error", () => undefined);
}

/** Wraps the real SQS publisher and records which worker sent which event. */
class RecordingPublisher implements EventPublisher {
  readonly sent: string[] = [];
  constructor(private readonly inner: EventPublisher) {}
  async publish(messages: OutboxMessage[]): Promise<PublishResult> {
    const result = await this.inner.publish(messages);
    this.sent.push(...result.published);
    return result;
  }
}

function worker(name: string, publisher: EventPublisher, leaseMs = 5_000) {
  return new OutboxPublisherWorker(store, publisher, new SystemClock(), h.metrics, quiet(), {
    instanceId: name,
    batchSize: 7,
    leaseMs,
    pollIntervalMs: 20,
    backoff: { baseDelayMs: 200, maxDelayMs: 1_000 },
  });
}

async function seed(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => uuid());
  for (const id of ids) {
    await h.ds.query(
      `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, next_attempt_at)
       VALUES ($1, $2, 'OutboxTest', $3, now(), now())`,
      [id, `agg-${id.slice(-4)}`, JSON.stringify({ eventId: id, eventType: "OutboxTest", version: 1, data: {} })],
    );
  }
  return ids;
}

async function rows(ids: string[]) {
  return (await h.ds.query(
    `SELECT id, attempts, published_at IS NOT NULL AS published, last_error FROM outbox_messages WHERE id = ANY($1)`,
    [ids],
  )) as { id: string; attempts: number; published: boolean; last_error: string | null }[];
}

describe("transactional outbox", () => {
  test("two concurrent publishers split the work: every event is published exactly once", async () => {
    const ids = await seed(60);
    const a = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.events));
    const b = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.events));
    const run = async (w: OutboxPublisherWorker) => {
      while ((await w.publishBatch()).published > 0) {
        // keep draining
      }
    };
    await Promise.all([run(worker("publisher-a", a)), run(worker("publisher-b", b))]);

    expect((await rows(ids)).every((r) => r.published && r.attempts === 1)).toBe(true);
    const mine = new Set(ids);
    const sentA = a.sent.filter((id) => mine.has(id));
    const sentB = b.sent.filter((id) => mine.has(id));
    expect(sentA.length).toBeGreaterThan(0);
    expect(sentB.length).toBeGreaterThan(0);
    expect(sentA.length + sentB.length).toBe(ids.length);
    expect(new Set([...sentA, ...sentB]).size).toBe(ids.length);

    const received = await drain(sqs, queues.urls.events);
    const receivedIds = received.map((m) => m.MessageAttributes?.eventId?.StringValue);
    expect(new Set(receivedIds.filter((id) => id && mine.has(id))).size).toBe(ids.length);
  });

  test("a publisher that dies after claiming loses its lease; another one publishes", async () => {
    const ids = await seed(5);
    // "Dead" publisher: claims with a short lease, then never publishes.
    const claimed = await store.claimDue("dead-publisher", 100, 1_000);
    expect(claimed.map((m) => m.id)).toEqual(expect.arrayContaining(ids));

    const survivor = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.events));
    await worker("survivor", survivor).publishBatch();
    expect(survivor.sent.filter((id) => ids.includes(id))).toEqual([]); // lease still held

    await Bun.sleep(1_200);
    await worker("survivor", survivor).publishBatch();
    expect(survivor.sent.filter((id) => ids.includes(id)).sort()).toEqual([...ids].sort());
    expect((await rows(ids)).every((r) => r.published)).toBe(true);

    // The dead publisher waking up late cannot "re-publish" in the database.
    await store.markPublished(ids, new Date());
    expect((await rows(ids)).every((r) => r.attempts === 1)).toBe(true);
    await drain(sqs, queues.urls.events, 1);
  });

  test("broker outage: events are rescheduled with backoff, never dropped, then published", async () => {
    const ids = await seed(3);
    const unreachable = new SQSClient({
      region: "us-east-1",
      endpoint: "http://127.0.0.1:9",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      maxAttempts: 1,
    });
    await worker("broken", new SqsEventPublisher(unreachable, queues.urls.events)).publishBatch();
    unreachable.destroy();

    const failed = await rows(ids);
    expect(failed.every((r) => !r.published && r.attempts === 1 && r.last_error !== null)).toBe(true);
    const [due] = await h.ds.query(`SELECT bool_and(next_attempt_at > now()) AS later FROM outbox_messages WHERE id = ANY($1)`, [ids]);
    expect(due.later).toBe(true);

    const healthy = worker("healthy", new SqsEventPublisher(sqs, queues.urls.events));
    await Bun.sleep(400);
    for (let i = 0; i < 10 && !(await rows(ids)).every((r) => r.published); i++) {
      await healthy.publishBatch();
      await Bun.sleep(200);
    }
    expect((await rows(ids)).every((r) => r.published && r.attempts === 2 && r.last_error === null)).toBe(true);
    await drain(sqs, queues.urls.events, 1);
  });
});
