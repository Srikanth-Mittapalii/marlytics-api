import * as amqp from 'amqplib';
import { ConsumerGroup, EventEnvelope, ROUTES } from '../../contracts/src';
import { backoffMs, DeadLetter, DeliveryHandler, EventBus } from './event-bus';
import { logger } from './logger';

const EXCHANGE = 'marlytics.events';

/**
 * RabbitMQ implementation for production scale (EVENT_BUS=rabbit).
 * Topology per consumer group: a durable main queue bound to the group's event types (same static ROUTES table),
 * a retry queue whose messages expire back into the main queue, and a dead queue for messages that exhausted retries.
 * Publishing uses confirm channels so the outbox only marks an event dispatched after the broker has accepted it.
 * Idempotency still comes from each service's inbox, because RabbitMQ delivers at least once.
 */
export class RabbitEventBus implements EventBus {
  private conn?: amqp.Connection;
  private pub?: amqp.ConfirmChannel;
  private consumers: amqp.Channel[] = [];

  constructor(private readonly url: string, private readonly maxAttempts = 8) {}

  async init(): Promise<this> {
    this.conn = await amqp.connect(this.url, { clientProperties: { connection_name: 'marlytics' } });
    this.conn.on('error', (e: Error) => logger().error({ err: e }, 'rabbitmq connection error'));
    this.pub = await this.conn.createConfirmChannel();
    await this.pub.assertExchange(EXCHANGE, 'topic', { durable: true });
    return this;
  }

  private async topology(ch: amqp.Channel, group: ConsumerGroup) {
    const main = `marlytics.${group}`;
    await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
    await ch.assertQueue(main, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    await ch.assertQueue(`${main}.retry`, { durable: true, arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': main } });
    await ch.assertQueue(`${main}.dead`, { durable: true });
    for (const [type, groups] of Object.entries(ROUTES)) if (groups.includes(group)) await ch.bindQueue(main, EXCHANGE, type);
    return main;
  }

  async publish(envelopes: EventEnvelope[]): Promise<void> {
    if (!this.pub) throw new Error('RabbitEventBus not initialised');
    for (const env of envelopes) {
      this.pub.publish(EXCHANGE, env.type, Buffer.from(JSON.stringify(env)), { persistent: true, messageId: env.id, contentType: 'application/json', correlationId: env.correlationId, timestamp: Date.now() });
    }
    await this.pub.waitForConfirms();
  }

  async consume(group: ConsumerGroup, handler: DeliveryHandler, { concurrency = 4 } = {}): Promise<void> {
    const ch = await this.conn!.createChannel();
    this.consumers.push(ch);
    const main = await this.topology(ch, group);
    await ch.prefetch(concurrency);
    await ch.consume(main, async (msg: amqp.ConsumeMessage | null) => {
      if (!msg) return;
      const attempts = Number(msg.properties.headers?.['x-attempts'] || 0) + 1;
      try {
        await handler(JSON.parse(msg.content.toString()));
        ch.ack(msg);
      } catch (e: any) {
        const headers = { ...msg.properties.headers, 'x-attempts': attempts, 'x-last-error': String(e?.message || e).slice(0, 500) };
        const target = attempts >= this.maxAttempts ? `${main}.dead` : `${main}.retry`;
        ch.sendToQueue(target, msg.content, { ...msg.properties, headers, persistent: true, expiration: target.endsWith('.retry') ? String(backoffMs(attempts)) : undefined });
        ch.ack(msg);
        logger().warn({ group, attempts, err: headers['x-last-error'] }, target.endsWith('.dead') ? 'event moved to dead letters' : 'event handler failed; will retry');
      }
    });
  }

  async stop(): Promise<void> {
    await Promise.allSettled(this.consumers.map((c) => c.close()));
    await this.pub?.close().catch(() => undefined);
    await this.conn?.close().catch(() => undefined);
  }

  async healthy(): Promise<boolean> { return !!this.conn && !!this.pub; }

  async deadLetters(group: ConsumerGroup): Promise<DeadLetter[]> {
    // Inspecting messages in RabbitMQ is done with the management UI; this returns only the count.
    const ch = await this.conn!.createChannel();
    try {
      const q = await ch.checkQueue(`marlytics.${group}.dead`);
      return q.messageCount ? [{ id: `${q.messageCount} messages`, eventId: '-', group, type: 'audit.recorded', attempts: this.maxAttempts, lastError: 'See RabbitMQ management UI' }] : [];
    } finally { await ch.close(); }
  }

  async replay(group: ConsumerGroup): Promise<boolean> {
    const ch = await this.conn!.createChannel();
    try {
      const main = `marlytics.${group}`;
      let msg: amqp.GetMessage | false;
      let moved = 0;
      while ((msg = await ch.get(`${main}.dead`)) && moved < 1000) {
        ch.sendToQueue(main, msg.content, { ...msg.properties, headers: { ...msg.properties.headers, 'x-attempts': 0 }, persistent: true });
        ch.ack(msg); moved++;
      }
      return moved > 0;
    } finally { await ch.close(); }
  }

  async backlog(group: ConsumerGroup): Promise<Record<string, number>> {
    const ch = await this.conn!.createChannel();
    try {
      const main = `marlytics.${group}`;
      const [m, r, d] = await Promise.all([ch.checkQueue(main), ch.checkQueue(`${main}.retry`), ch.checkQueue(`${main}.dead`)]);
      return { pending: m.messageCount, retrying: r.messageCount, dead: d.messageCount };
    } finally { await ch.close(); }
  }
}
