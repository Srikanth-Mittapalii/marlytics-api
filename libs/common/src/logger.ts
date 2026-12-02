import pino, { Logger } from 'pino';
import type { LoggerService } from '@nestjs/common';
import { currentContext } from './context';

/** Anything that could carry a secret or personal data is removed before a log line is written. */
export const REDACT_PATHS = [
  'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-internal-key"]', 'req.headers["idempotency-key"]',
  'res.headers["set-cookie"]',
  '*.password', '*.newPassword', '*.currentPassword', '*.passwordHash', '*.token', '*.accessToken', '*.refreshToken',
  '*.tokenCipher', '*.secret', '*.email', '*.phone', '*.authorText', '*.text', '*.caption'
];

let root: Logger | undefined;

export function createLogger(service: string, level = 'info'): Logger {
  root = pino({
    name: service,
    level,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const c = currentContext();
      return c ? { correlationId: c.correlationId, workspaceId: c.workspaceId, userId: c.userId } : {};
    }
  });
  return root;
}

export function logger(): Logger {
  if (!root) root = createLogger('marlytics');
  return root;
}

/** Routes Nest's own framework logs through pino so every line is structured JSON. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly l: Logger) {}
  log(message: any, context?: string) { this.l.info({ context }, String(message)); }
  error(message: any, trace?: string, context?: string) { this.l.error({ context, trace }, String(message)); }
  warn(message: any, context?: string) { this.l.warn({ context }, String(message)); }
  debug(message: any, context?: string) { this.l.debug({ context }, String(message)); }
  verbose(message: any, context?: string) { this.l.trace({ context }, String(message)); }
}
