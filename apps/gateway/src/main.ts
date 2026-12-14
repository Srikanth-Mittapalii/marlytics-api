import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { correlationMiddleware, createLogger, loadConfig } from '../../../libs/common/src';

/**
 * The only public entry point. It does not hold business logic or trust: every service still verifies the JWT and workspace itself.
 * Responsibilities: TLS termination point (behind a load balancer), security headers, CORS allowlist, rate limits,
 * body-size limit, blocking internal routes, correlation ids and routing.
 */
const cfg = loadConfig('gateway');
const log = createLogger('gateway', cfg.logLevel);
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const ROUTES: [string, keyof typeof cfg.serviceUrls][] = [
  ['/api/auth', 'identity'], ['/api/me', 'identity'], ['/api/workspaces', 'identity'], ['/api/workspace', 'identity'], ['/api/platform', 'identity'], ['/api/.well-known', 'identity'],
  ['/api/channels', 'channels'],
  ['/api/media', 'content'], ['/api/posts', 'content'], ['/api/approvals', 'content'], ['/api/calendar', 'content'],
  ['/api/publishing', 'publishing'],
  ['/api/engagement', 'engagement'],
  ['/api/analytics', 'analytics']
];

app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } }, crossOriginResourcePolicy: { policy: 'same-site' } }));
app.use(correlationMiddleware);
app.use(pinoHttp({ logger: log, genReqId: (req) => (req as any).id, autoLogging: { ignore: (req) => (req.url || '').startsWith('/health') }, serializers: { req: (r) => ({ id: r.id, method: r.method, url: r.url }), res: (r) => ({ statusCode: r.statusCode }) } }));

// CORS allowlist (no wildcard; credentials are bearer tokens, not cookies).
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && cfg.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,x-workspace-id,idempotency-key,x-correlation-id');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'x-correlation-id,idempotent-replayed,retry-after');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') { res.status(origin && cfg.corsOrigins.includes(origin) ? 204 : 403).end(); return; }
  next();
});

const problem = (res: Response, status: number, code: string, detail: string) =>
  res.status(status).type('application/problem+json').json({ type: `https://docs.marlytics.app/errors/${code}`, title: code.replace(/_/g, ' '), status, code, detail, correlationId: res.getHeader('x-correlation-id') });

// Internal service-to-service routes are never reachable from outside.
app.use((req, res, next) => (/\/internal(\/|$)/i.test(req.path) ? problem(res, 404, 'not_found', 'Not found.') : next()));

// Body size limit enforced before proxying (the services enforce it too).
// Image uploads (POST /api/media) may be up to 9 MB; everything else stays at 1 MB.
app.use((req, res, next) => {
  const max = req.method === 'POST' && req.path === '/api/media' ? 9 * 1_048_576 : 1_048_576;
  return Number(req.headers['content-length'] || 0) > max ? problem(res, 413, 'payload_too_large', 'The request body is too large.') : next();
});

const limiter = (windowMs: number, limit: number, code: string) => rateLimit({
  windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (_req, res) => problem(res, 429, code, 'Too many requests. Slow down and try again shortly.')
});
app.use('/api/auth/login', limiter(15 * 60_000, Number(process.env.LOGIN_RATE_LIMIT || 20), 'too_many_login_attempts'));
app.use('/api/auth/register', limiter(60 * 60_000, Number(process.env.REGISTER_RATE_LIMIT || 10), 'too_many_registrations'));
app.use('/api', limiter(60_000, Number(process.env.API_RATE_LIMIT || 600), 'rate_limited'));

app.get('/health/live', (_req, res) => res.json({ status: 'ok', service: 'gateway' }));
app.get('/health/ready', async (_req, res) => {
  const entries = await Promise.all(Object.entries(cfg.serviceUrls).map(async ([name, url]) => {
    try { const r = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(2000) }); return [name, r.ok ? 'up' : 'degraded'] as const; }
    catch { return [name, 'down'] as const; }
  }));
  const checks = Object.fromEntries(entries);
  const ok = entries.every(([, s]) => s === 'up');
  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', checks });
});

for (const [prefix, target] of ROUTES) {
  app.use(prefix, createProxyMiddleware({
    target: cfg.serviceUrls[target],
    changeOrigin: true,
    pathRewrite: (path) => prefix.replace(/^\/api/, '') + path,
    proxyTimeout: 25_000,
    timeout: 25_000,
    xfwd: true,
    on: {
      proxyReq: (proxyReq, req) => {
        proxyReq.removeHeader('x-internal-key'); // never forward a caller-supplied internal key
        proxyReq.setHeader('x-correlation-id', (req as any).id);
      },
      error: (err, _req, res) => {
        log.warn({ err: (err as Error).message, target }, 'upstream error');
        const r = res as Response;
        if (!r.headersSent && typeof r.status === 'function') problem(r, 503, 'service_unavailable', `The ${target} service is unavailable. Try again shortly.`);
      }
    }
  }));
}

app.use('/api', (_req, res) => problem(res, 404, 'not_found', 'Not found.'));
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => { log.error({ err }, 'gateway error'); problem(res, 500, 'internal_error', 'Something went wrong.'); });

const server = app.listen(cfg.port, process.env.HOST || '127.0.0.1', () => log.info({ port: cfg.port, routes: ROUTES.length }, 'gateway listening'));
server.headersTimeout = 30_000;
server.requestTimeout = 30_000;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log.info('gateway shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); });
