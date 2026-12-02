import { Collection, MongoBulkWriteError } from 'mongodb';
import { ConsumerGroup, EventEnvelope, EventType, ROUTES } from '../../contracts/src';
import { MongoService } from './mongo';
import { logger } from './logger';

export const EVENT_BUS = Symbol('EVENT_BUS');
export type DeliveryHandler = (env: EventEnvelope) => Promise<void>;

export interface DeadLetter { id: string; group: string; type: EventType; attempts: number; lastError?: string; failedAt?: Date; eventId: string }

export interface EventBus {
  /** Must be idempotent per event id: publishing the same event twice delivers it once per consumer group. */
  publish(envelopes: EventEnvelope[]): Promise<void>;
  consume(group: ConsumerGroup, handler: DeliveryHandler, opts?: { concurrency?: number }): Promise<void>;
  stop(): Promise<void>;
  healthy(): Promise<boolean>;
  deadLetters(group: ConsumerGroup): Promise<DeadLetter[]>;
  replay(group: ConsumerGroup, id: string): Promise<boolean>;
  backlog(group: ConsumerGroup): Promise<Record<string, number>>;
}

interface DeliveryDoc {
  _id: string; // `${eventId}:${group}` makes publish idempotent
  eventId: string;
  group: ConsumerGroup;
  type: EventType;
  envelope: EventEnvelope;
  status: 'pending' | 'processing' | 'done' | 'dead';
  attempts: number;
  nextAttemptAt: Date;
  leaseUntil?: Date;
  lastError?: string;
  createdAt: Date;
  doneAt?: Date;
  failedAt?: Date;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function backoffMs(attempt: number, baseMs = 500, maxMs = 60_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2)); // "equal jitter": never zero, spreads retries out
}

/**
 * Durable bus on MongoDB: one delivery record per (event, consumer group).
 * Workers claim records with a lease, so a crashed worker's delivery is picked up again after the lease expires.
 * Failed deliveries retry with exponential backoff and move to "dead" after maxAttempts, where they can be inspected and replayed.
 */
export class MongoEventBus implements EventBus {
  private readonly col: Collection<DeliveryDoc>;
  private running = false;
  private workers: Promise<void>[] = [];

  constructor(mongo: MongoService, busDbName: string, private readonly opts = { leaseMs: 30_000, maxAttempts: 8, idlePollMs: 250 }) {
    this.col = mongo.dbNamed(busDbName).collection<DeliveryDoc>('deliveries');
  }

  async init(): Promise<this> {
    await this.col.createIndexes([
      { key: { group: 1, status: 1, nextAttemptAt: 1 } },
      { key: { group: 1, status: 1, leaseUntil: 1 } },
      { key: { doneAt: 1 }, expireAfterSeconds: 7 * 24 * 3600 }
    ]);
    return this;
  }

  async publish(envelopes: EventEnvelope[]): Promise<void> {
    const now = new Date();
    const docs: DeliveryDoc[] = [];
    for (const env of envelopes) {
      for (const group of ROUTES[env.type] || []) {
        docs.push({ _id: `${env.id}:${group}`, eventId: env.id, group, type: env.type, envelope: env, status: 'pending', attempts: 0, nextAttemptAt: now, createdAt: now });
      }
    }
    if (!docs.length) return;
    try {
      await this.col.insertMany(docs, { ordered: false });
    } catch (e) {
      // Already-published deliveries (duplicate _id) are fine; anything else is a real failure.
      const writeErrors = e instanceof MongoBulkWriteError ? (Array.isArray(e.writeErrors) ? e.writeErrors : [e.writeErrors]) : null;
      if (!writeErrors || writeErrors.some((w: any) => w.code !== 11000)) throw e;
    }
  }

  async consume(group: ConsumerGroup, handler: DeliveryHandler, { concurrency = 4 } = {}): Promise<void> {
    this.running = true;
    for (let i = 0; i < concurrency; i++) this.workers.push(this.loop(group, handler));
  }

  private async claim(group: ConsumerGroup): Promise<DeliveryDoc | null> {
    const now = new Date();
    return this.col.findOneAndUpdate(
      { group, $or: [{ status: 'pending', nextAttemptAt: { $lte: now } }, { status: 'processing', leaseUntil: { $lt: now } }] },
      { $set: { status: 'processing', leaseUntil: new Date(now.getTime() + this.opts.leaseMs) }, $inc: { attempts: 1 } },
      { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }
    );
  }

  private async loop(group: ConsumerGroup, handler: DeliveryHandler): Promise<void> {
    while (this.running) {
      let d: DeliveryDoc | null = null;
      try {
        d = await this.claim(group);
      } catch (e) {
        logger().warn({ err: e, group }, 'event bus claim failed; backing off');
        await sleep(1000 + Math.random() * 1000);
        continue;
      }
      if (!d) { await sleep(this.opts.idlePollMs + Math.random() * 100); continue; }
      try {
        await handler(d.envelope);
        await this.col.updateOne({ _id: d._id }, { $set: { status: 'done', doneAt: new Date() }, $unset: { leaseUntil: '', lastError: '' } });
      } catch (e: any) {
        const dead = d.attempts >= this.opts.maxAttempts;
        const lastError = String(e?.message || e).slice(0, 500);
        logger()[dead ? 'error' : 'warn']({ group, type: d.type, eventId: d.eventId, attempts: d.attempts, err: lastError }, dead ? 'event moved to dead letters' : 'event handler failed; will retry');
        await this.col.updateOne({ _id: d._id }, {
          $set: dead ? { status: 'dead', lastError, failedAt: new Date() } : { status: 'pending', lastError, nextAttemptAt: new Date(Date.now() + backoffMs(d.attempts)) },
          $unset: { leaseUntil: '' }
        }).catch(() => undefined);
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.allSettled(this.workers);
    this.workers = [];
  }

  async healthy(): Promise<boolean> {
    try { await this.col.estimatedDocumentCount(); return true; } catch { return false; }
  }

  async deadLetters(group: ConsumerGroup): Promise<DeadLetter[]> {
    const docs = await this.col.find({ group, status: 'dead' }).sort({ failedAt: -1 }).limit(100).toArray();
    return docs.map((d) => ({ id: d._id, eventId: d.eventId, group: d.group, type: d.type, attempts: d.attempts, lastError: d.lastError, failedAt: d.failedAt }));
  }

  async replay(group: ConsumerGroup, id: string): Promise<boolean> {
    const r = await this.col.updateOne({ _id: id, group, status: 'dead' }, { $set: { status: 'pending', attempts: 0, nextAttemptAt: new Date() }, $unset: { lastError: '', failedAt: '' } });
    return r.modifiedCount === 1;
  }

  async backlog(group: ConsumerGroup): Promise<Record<string, number>> {
    const rows = await this.col.aggregate<{ _id: string; n: number }>([{ $match: { group, status: { $ne: 'done' } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray();
    return Object.fromEntries(rows.map((r) => [r._id, r.n]));
  }
}
