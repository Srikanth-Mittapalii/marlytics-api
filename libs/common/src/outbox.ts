import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ClientSession, Collection, MongoServerError } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { ConsumerGroup, EventEnvelope, EventType } from '../../contracts/src';
import { AppConfig, CONFIG } from './config';
import { currentContext, runWithContext } from './context';
import { EVENT_BUS, EventBus } from './event-bus';
import { logger } from './logger';
import { MONGO, MongoService } from './mongo';

interface OutboxDoc { _id: string; envelope: EventEnvelope; createdAt: Date; dispatchedAt: Date | null; lockedUntil?: Date | null; lockToken?: string; attempts: number }

/**
 * Transactional outbox: the event is written in the same transaction as the state change,
 * so "saved but event lost" and "event sent but save rolled back" cannot happen.
 */
@Injectable()
export class OutboxWriter {
  private readonly col: Collection<OutboxDoc>;
  constructor(@Inject(MONGO) mongo: MongoService, @Inject(CONFIG) private readonly cfg: AppConfig) {
    this.col = mongo.collection<OutboxDoc>('outbox');
  }

  async add<T>(session: ClientSession, type: EventType, workspaceId: string | null, payload: T): Promise<EventEnvelope<T>> {
    const envelope: EventEnvelope<T> = {
      id: randomUUID(), type, workspaceId, occurredAt: new Date().toISOString(), source: this.cfg.service,
      correlationId: currentContext()?.correlationId, payload
    };
    await this.col.insertOne({ _id: envelope.id, envelope, createdAt: new Date(), dispatchedAt: null, attempts: 0 }, { session });
    return envelope;
  }
}

/** Moves committed outbox records to the bus. Safe to run on several instances: records are claimed with a lease. */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly col: Collection<OutboxDoc>;
  private running = false;
  private loopPromise?: Promise<void>;

  constructor(@Inject(MONGO) mongo: MongoService, @Inject(EVENT_BUS) private readonly bus: EventBus) {
    this.col = mongo.collection<OutboxDoc>('outbox');
  }

  async onApplicationBootstrap() {
    await this.col.createIndexes([
      { key: { dispatchedAt: 1, createdAt: 1 } },
      { key: { lockToken: 1 } },
      { key: { dispatchedAt: 1 }, expireAfterSeconds: 7 * 24 * 3600, name: 'ttl_dispatched', partialFilterExpression: { dispatchedAt: { $type: 'date' } } }
    ]);
    this.running = true;
    this.loopPromise = this.loop();
  }

  async onApplicationShutdown() {
    this.running = false;
    await this.loopPromise;
  }

  async pending(): Promise<number> {
    return this.col.countDocuments({ dispatchedAt: null });
  }

  /** One relay pass; returns how many events were dispatched. Exposed for tests. */
  async tick(batch = 100): Promise<number> {
    const now = new Date();
    const free = { dispatchedAt: null, $or: [{ lockedUntil: null }, { lockedUntil: { $exists: false } }, { lockedUntil: { $lt: now } }] };
    const candidates = await this.col.find(free, { projection: { _id: 1 }, sort: { createdAt: 1 }, limit: batch }).toArray();
    if (!candidates.length) return 0;
    const token = randomUUID();
    await this.col.updateMany({ ...free, _id: { $in: candidates.map((c) => c._id) } }, { $set: { lockedUntil: new Date(now.getTime() + 30_000), lockToken: token } });
    const docs = await this.col.find({ lockToken: token }, { sort: { createdAt: 1 } }).toArray();
    if (!docs.length) return 0;
    try {
      await this.bus.publish(docs.map((d) => d.envelope));
      await this.col.updateMany({ lockToken: token }, { $set: { dispatchedAt: new Date(), lockedUntil: null } });
      return docs.length;
    } catch (e) {
      logger().warn({ err: e, count: docs.length }, 'outbox publish failed; will retry');
      await this.col.updateMany({ lockToken: token }, { $set: { lockedUntil: new Date(Date.now() + 2000) }, $inc: { attempts: 1 } });
      return 0;
    }
  }

  private async loop() {
    while (this.running) {
      let n = 0;
      try { n = await this.tick(); } catch (e) { logger().warn({ err: e }, 'outbox relay pass failed'); }
      if (!n) await new Promise((r) => setTimeout(r, 200));
    }
  }
}

export type EventHandler<T = any> = (payload: T, env: EventEnvelope<T>, session: ClientSession) => Promise<void>;
export const CONSUMER_GROUP = Symbol('CONSUMER_GROUP');

/**
 * Consumer side with an inbox: the event id is recorded in the same transaction as the handler's writes.
 * A redelivered event finds its id already recorded and is skipped, so handlers are effectively exactly-once.
 */
@Injectable()
export class EventConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly handlers = new Map<EventType, EventHandler>();
  private readonly inbox: Collection<{ _id: string; type: string; processedAt: Date }>;

  constructor(@Inject(MONGO) private readonly mongo: MongoService, @Inject(EVENT_BUS) private readonly bus: EventBus, @Inject(CONSUMER_GROUP) private readonly group: ConsumerGroup | null) {
    this.inbox = mongo.collection('inbox');
  }

  on<T>(type: EventType, handler: EventHandler<T>): void {
    this.handlers.set(type, handler as EventHandler);
  }

  async onApplicationBootstrap() {
    if (!this.group) return;
    await this.inbox.createIndex({ processedAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
    await this.bus.consume(this.group, (env) => this.deliver(env));
  }

  async onApplicationShutdown() {
    await this.bus.stop();
  }

  async deliver(env: EventEnvelope): Promise<void> {
    const handler = this.handlers.get(env.type);
    if (!handler) return;
    await runWithContext({ correlationId: env.correlationId || env.id, workspaceId: env.workspaceId || undefined }, async () => {
      try {
        await this.mongo.withTransaction(async (session) => {
          await this.inbox.insertOne({ _id: `${this.group || 'default'}:${env.id}`, type: env.type, processedAt: new Date() }, { session });
          await handler(env.payload, env, session);
        });
      } catch (e) {
        if (e instanceof MongoServerError && e.code === 11000 && /inbox/.test(e.message)) {
          logger().debug({ eventId: env.id, type: env.type }, 'duplicate event skipped');
          return;
        }
        throw e;
      }
    });
  }
}
