import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { AppConfig } from './config';
import { correlationMiddleware } from './context';
import { createLogger, NestPinoLogger } from './logger';

/** Common HTTP hardening for every microservice. */
export async function bootstrapService(rootModule: unknown, cfg: AppConfig, title: string): Promise<INestApplication> {
  const log = createLogger(cfg.service, cfg.logLevel);
  const app = await NestFactory.create<NestExpressApplication>(rootModule, { logger: new NestPinoLogger(log), bodyParser: false });
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('raw', { type: ['image/jpeg', 'image/png'], limit: '9mb' }); // image uploads (content-service POST /media)
  app.use(helmet());
  app.use(correlationMiddleware);
  app.use(pinoHttp({
    logger: log,
    genReqId: (req) => (req as any).id,
    autoLogging: { ignore: (req) => (req.url || '').startsWith('/health') },
    serializers: { req: (r) => ({ id: r.id, method: r.method, url: r.url }), res: (r) => ({ statusCode: r.statusCode }) }
  }));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: false }, stopAtFirstError: false }));
  app.enableShutdownHooks();

  if (cfg.swagger) {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle(`Marlytics ${title}`).setVersion('1.0')
      .addBearerAuth().addApiKey({ type: 'apiKey', in: 'header', name: 'X-Workspace-Id' }, 'workspace').build());
    SwaggerModule.setup('docs', app, doc);
  }

  await app.listen(cfg.port, process.env.HOST || '127.0.0.1');
  log.info({ port: cfg.port }, `${title} listening`);
  return app;
}
