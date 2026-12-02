import { DynamicModule, Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConsumerGroup } from '../../contracts/src';
import { AuthGuard, JwtTokens } from './auth';
import { AppConfig, CONFIG } from './config';
import { ProblemDetailsFilter } from './errors';
import { EVENT_BUS, MongoEventBus } from './event-bus';
import { IdempotencyInterceptor } from './idempotency';
import { MONGO, MongoService } from './mongo';
import { OpsController } from './ops.controller';
import { CONSUMER_GROUP, EventConsumer, OutboxRelay, OutboxWriter } from './outbox';
import { RabbitEventBus } from './rabbit-bus';
import { InternalHttp } from './resilience';

/** Wires the shared safety and reliability building blocks into a service. */
@Global()
@Module({})
export class CommonModule {
  static forRoot(cfg: AppConfig, group: ConsumerGroup | null): DynamicModule {
    return {
      module: CommonModule,
      controllers: [OpsController],
      providers: [
        { provide: CONFIG, useValue: cfg },
        { provide: CONSUMER_GROUP, useValue: group },
        { provide: MONGO, useFactory: () => new MongoService(cfg).connect() },
        {
          provide: EVENT_BUS,
          inject: [MONGO],
          useFactory: (mongo: MongoService) => (cfg.eventBus === 'rabbit' ? new RabbitEventBus(cfg.rabbitUrl!).init() : new MongoEventBus(mongo, cfg.busDbName).init())
        },
        JwtTokens,
        OutboxWriter,
        OutboxRelay,
        EventConsumer,
        InternalHttp,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter }
      ],
      exports: [CONFIG, CONSUMER_GROUP, MONGO, EVENT_BUS, JwtTokens, OutboxWriter, OutboxRelay, EventConsumer, InternalHttp]
    };
  }
}
