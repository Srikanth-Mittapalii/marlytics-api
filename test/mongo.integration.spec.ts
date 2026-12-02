/**
 * Integration tests for the reliability building blocks against a real MongoDB replica set.
 * Skipped automatically when MongoDB is not reachable (set MONGO_URI to run them in CI).
 */
import { MongoClient } from 'mongodb';
import { EventEnvelope } from '../libs/contracts/src';
import { AppConfig } from '../libs/common/src/config';
import { MongoService } from '../libs/common/src/mongo';
import { MongoEventBus } from '../libs/common/src/event-bus';
import { EventConsumer, OutboxRelay, OutboxWriter } from '../libs/common/src/outbox';
import { TenantDoc, TenantRepository } from '../libs/common/src/tenant-repository';

const URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const DB = `mx_it_${process.pid}`;
let available = false;

beforeAll(async () => {
  try { const c = await MongoClient.connect(URI, { serverSelectionTimeoutMS: 1500 }); await c.close(); available = true; } catch { available = false; }
});

const cfg = (service: string) => ({ service, mongoUri: URI, dbName: `${DB}_${service}`, busDbName: `${DB}_bus` } as unknown as AppConfig);
const itMongo = (name: string, fn: () => Promise<void>) => it(name, async () => { if (!available) return console.warn(`skipped (no MongoDB): ${name}`); await fn(); }, 20_000);

afterAll(async () => {
  if (!available) return;
  const c = await MongoClient.connect(URI);
  for (const d of (await c.db().admin().listDatabases()).databases) if (d.name.startsWith(DB)) await c.db(d.name).dropDatabase();
  await c.close();
});

interface Note extends TenantDoc { text: string }

describe('TenantRepository', () => {
  itMongo('scopes reads by workspace and enforces optimistic concurrency', async () => {
    const m = await new MongoService(cfg('repo')).connect();
    const repo = new TenantRepository<Note>(m, 'notes', 'Note');
    const a = await repo.insert('ws_a', { _id: 'n1', text: 'hello' } as any);
    expect(a.version).toBe(1);
    await expect(repo.get('ws_b', 'n1')).rejects.toMatchObject({ status: 404 });
    expect(() => repo.find('ws_a', { workspaceId: 'ws_b' } as any)).toThrow(/Do not pass workspaceId/);
    const u = await repo.update('ws_a', 'n1', 1, { text: 'v2' });
    expect(u.version).toBe(2);
    await expect(repo.update('ws_a', 'n1', 1, { text: 'stale' })).rejects.toMatchObject({ status: 409, code: 'version_conflict' });
    await expect(repo.update('ws_a', 'n1', 2, { workspaceId: 'ws_b', text: 'v3' } as any)).resolves.toMatchObject({ workspaceId: 'ws_a', text: 'v3' });
    await m.close();
  });
});

describe('outbox → bus → inbox', () => {
  itMongo('delivers once per consumer group, skips duplicates and rolls back with the transaction', async () => {
    const producer = await new MongoService(cfg('producer')).connect();
    const consumerDb = await new MongoService(cfg('consumer')).connect();
    const bus = await new MongoEventBus(producer, `${DB}_bus`, { leaseMs: 5000, maxAttempts: 3, idlePollMs: 50 }).init();
    const writer = new OutboxWriter(producer, cfg('producer'));
    const relay = new OutboxRelay(producer, bus);

    // A rolled-back transaction must not emit its event.
    await producer.withTransaction(async (s) => { await writer.add(s, 'workspace.updated', 'ws_a', { n: 0 }); throw Object.assign(new Error('rollback'), { noRetry: true }); }).catch(() => undefined);
    let env!: EventEnvelope;
    await producer.withTransaction(async (s) => { env = await writer.add(s, 'workspace.updated', 'ws_a', { n: 1 }); });
    expect(await relay.tick()).toBe(1);
    expect(await relay.tick()).toBe(0);

    // Publishing the same event again (e.g. relay crashed before marking it dispatched) creates no new deliveries.
    await bus.publish([env]);
    const deliveries = await producer.dbNamed(`${DB}_bus`).collection('deliveries').countDocuments({ eventId: env.id });
    expect(deliveries).toBe(3); // content, engagement, analytics

    let handled = 0;
    const consumer = new EventConsumer(consumerDb, bus, 'content');
    consumer.on('workspace.updated', async () => { handled++; });
    await consumer.deliver(env);
    await consumer.deliver(env); // redelivery
    expect(handled).toBe(1);

    // Failing handler: retried with backoff, then dead-lettered and replayable.
    const failing = new EventConsumer(consumerDb, bus, 'engagement');
    failing.on('workspace.updated', async () => { throw new Error('boom'); });
    await bus.consume('engagement', (e) => failing.deliver(e), { concurrency: 1 });
    await bus.consume('analytics', async () => undefined, { concurrency: 1 });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(await bus.deadLetters('engagement')).length) {
      await producer.dbNamed(`${DB}_bus`).collection('deliveries').updateMany({ group: 'engagement', status: 'pending' }, { $set: { nextAttemptAt: new Date() } });
      await new Promise((r) => setTimeout(r, 100));
    }
    const dead = await bus.deadLetters('engagement');
    expect(dead).toHaveLength(1);
    expect(dead[0].attempts).toBe(3);
    expect(dead[0].lastError).toContain('boom');
    expect(await bus.replay('engagement', dead[0].id)).toBe(true);
    await bus.stop();
    await producer.close(); await consumerDb.close();
  });
});
