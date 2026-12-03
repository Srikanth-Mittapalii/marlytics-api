import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONFIG = Symbol('CONFIG');

export interface AppConfig {
  service: string;
  env: 'development' | 'test' | 'production';
  port: number;
  logLevel: string;
  mongoUri: string;
  dbName: string;
  busDbName: string;
  eventBus: 'mongo' | 'rabbit';
  rabbitUrl?: string;
  jwtPublicKey: string;
  jwtPrivateKey?: string;
  jwtIssuer: string;
  jwtAudience: string;
  accessTtlSec: number;
  refreshTtlSec: number;
  internalApiKey: string;
  encryptionKey: Buffer;
  corsOrigins: string[];
  serviceUrls: Record<'identity' | 'channels' | 'content' | 'publishing' | 'engagement' | 'analytics', string>;
  swagger: boolean;
}

export const SERVICE_PORTS = { gateway: 4000, identity: 4001, channels: 4002, content: 4003, publishing: 4004, engagement: 4005, analytics: 4006 } as const;

const root = process.cwd();

/**
 * Development convenience, unless running in production: load keys/dev.env (written by `npm run keys`) and the optional
 * keys/meta.env (INSTAGRAM_APP_SECRET etc.). The keys folder is gitignored, so secrets never reach the repository.
 */
function loadDevEnv(): void {
  if (process.env.NODE_ENV === 'production') return;
  for (const name of ['dev.env', 'meta.env']) {
    const file = join(root, 'keys', name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  }
}

function pem(envName: string, fileName: string, required: boolean): string | undefined {
  const fromEnv = process.env[envName];
  if (fromEnv) return fromEnv.replace(/\\n/g, '\n');
  const file = join(root, 'keys', fileName);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  if (required) throw new Error(`${envName} is not set and keys/${fileName} does not exist. Run "npm run keys" for local development.`);
  return undefined;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}. Run "npm run keys" for local development.`);
  return v;
}

export function loadConfig(service: keyof typeof SERVICE_PORTS, opts: { signsTokens?: boolean } = {}): AppConfig {
  loadDevEnv();
  const env = (process.env.NODE_ENV as AppConfig['env']) || 'development';
  const encryptionKey = Buffer.from(required('ENCRYPTION_KEY'), 'base64');
  if (encryptionKey.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes, base64 encoded.');
  const internalApiKey = required('INTERNAL_API_KEY');
  if (internalApiKey.length < 32) throw new Error('INTERNAL_API_KEY must be at least 32 characters.');
  const host = (name: string, port: number) => process.env[`${name.toUpperCase()}_URL`] || `http://127.0.0.1:${port}`;
  const cfg: AppConfig = {
    service,
    env,
    port: Number(process.env.PORT || SERVICE_PORTS[service]),
    logLevel: process.env.LOG_LEVEL || (env === 'production' ? 'info' : 'debug'),
    mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0',
    dbName: process.env.MONGO_DB || `${process.env.MONGO_DB_PREFIX || 'marlytics_'}${service}`,
    busDbName: process.env.MONGO_BUS_DB || `${process.env.MONGO_DB_PREFIX || 'marlytics_'}bus`,
    eventBus: (process.env.EVENT_BUS as 'mongo' | 'rabbit') || 'mongo',
    rabbitUrl: process.env.RABBITMQ_URL,
    jwtPublicKey: pem('JWT_PUBLIC_KEY', 'jwt-public.pem', true)!,
    jwtPrivateKey: opts.signsTokens ? pem('JWT_PRIVATE_KEY', 'jwt-private.pem', true) : undefined,
    jwtIssuer: process.env.JWT_ISSUER || 'marlytics-identity',
    jwtAudience: process.env.JWT_AUDIENCE || 'marlytics',
    accessTtlSec: Number(process.env.ACCESS_TTL_SEC || 900),
    refreshTtlSec: Number(process.env.REFRESH_TTL_SEC || 60 * 60 * 24 * 14),
    internalApiKey,
    encryptionKey,
    corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:4200').split(',').map((s) => s.trim()).filter(Boolean),
    serviceUrls: {
      identity: host('identity', SERVICE_PORTS.identity),
      channels: host('channels', SERVICE_PORTS.channels),
      content: host('content', SERVICE_PORTS.content),
      publishing: host('publishing', SERVICE_PORTS.publishing),
      engagement: host('engagement', SERVICE_PORTS.engagement),
      analytics: host('analytics', SERVICE_PORTS.analytics)
    },
    swagger: process.env.SWAGGER ? process.env.SWAGGER === 'true' : env !== 'production'
  };
  if (cfg.eventBus === 'rabbit' && !cfg.rabbitUrl) throw new Error('EVENT_BUS=rabbit requires RABBITMQ_URL.');
  if (env === 'production' && cfg.corsOrigins.some((o) => o === '*')) throw new Error('Wildcard CORS is not allowed in production.');
  return cfg;
}
