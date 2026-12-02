import { Controller, Get, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { ConsumerGroup } from '../../contracts/src';
import { Internal, Public } from './auth';
import { AppConfig, CONFIG } from './config';
import { EVENT_BUS, EventBus } from './event-bus';
import { MONGO, MongoService } from './mongo';
import { OutboxRelay, CONSUMER_GROUP } from './outbox';
import { breakerStates } from './resilience';
import { NotFound } from './errors';

/** Liveness (process is up) and readiness (dependencies reachable) for orchestrators and load balancers. */
@ApiExcludeController()
@Controller()
export class OpsController {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(CONFIG) private readonly cfg: AppConfig,
    @Inject(CONSUMER_GROUP) private readonly group: ConsumerGroup | null,
    private readonly relay: OutboxRelay
  ) {}

  @Public() @Get('health/live')
  live() { return { status: 'ok', service: this.cfg.service }; }

  @Public() @Get('health/ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const [mongo, bus] = await Promise.all([this.mongo.ping(), this.bus.healthy()]);
    const ok = mongo && bus;
    if (!ok) res.status(503);
    return { status: ok ? 'ok' : 'error', service: this.cfg.service, checks: { mongo: mongo ? 'up' : 'down', eventBus: bus ? 'up' : 'down' }, breakers: breakerStates() };
  }

  @Internal() @Get('internal/ops/events')
  async events() {
    return {
      outboxPending: await this.relay.pending(),
      consumerGroup: this.group,
      backlog: this.group ? await this.bus.backlog(this.group) : {},
      deadLetters: this.group ? await this.bus.deadLetters(this.group) : []
    };
  }

  @Internal() @Post('internal/ops/dead-letters/:id/replay') @HttpCode(202)
  async replay(@Param('id') id: string) {
    if (!this.group || !(await this.bus.replay(this.group, id))) throw NotFound('Dead letter');
    return { replayed: id };
  }
}
