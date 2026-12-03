import { Inject, Injectable } from '@nestjs/common';
import CircuitBreaker from 'opossum';
import { AppConfig, CONFIG } from './config';
import { currentContext } from './context';
import { AppError } from './errors';
import { logger } from './logger';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RetryOptions { retries?: number; baseMs?: number; maxMs?: number; retryOn?: (e: any) => boolean }

/** Retry with exponential backoff and full jitter. Only for operations that are safe to repeat. */
export async function retry<T>(fn: (attempt: number) => Promise<T>, { retries = 3, baseMs = 200, maxMs = 5000, retryOn = () => true }: RetryOptions = {}): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= retries || !retryOn(e)) throw e;
      await sleep(Math.random() * Math.min(maxMs, baseMs * 2 ** attempt));
      attempt++;
    }
  }
}

const breakers = new Map<string, CircuitBreaker>();

/** One circuit breaker per dependency. When it is open, calls fail fast instead of piling up on a sick dependency. */
export function breaker<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>, opts: CircuitBreaker.Options = {}): CircuitBreaker<A, R> {
  const existing = breakers.get(name);
  if (existing) return existing as unknown as CircuitBreaker<A, R>;
  const b = new CircuitBreaker(fn, { timeout: 8000, errorThresholdPercentage: 50, resetTimeout: 10_000, volumeThreshold: 5, rollingCountTimeout: 30_000, ...opts, name });
  b.on('open', () => logger().warn({ breaker: name }, 'circuit opened'));
  b.on('halfOpen', () => logger().info({ breaker: name }, 'circuit half-open'));
  b.on('close', () => logger().info({ breaker: name }, 'circuit closed'));
  breakers.set(name, b as unknown as CircuitBreaker);
  return b;
}

export function breakerStates(): Record<string, 'open' | 'half-open' | 'closed'> {
  return Object.fromEntries([...breakers].map(([n, b]) => [n, b.opened ? 'open' : b.halfOpen ? 'half-open' : 'closed']));
}

export class UpstreamError extends AppError {
  constructor(public readonly target: string, status: number, public readonly body: any) {
    super(status >= 500 || status === 0 ? 503 : status, body?.code || 'upstream_error', body?.detail || `${target} is unavailable. Try again shortly.`);
  }
}

/**
 * Service-to-service HTTP client: per-target circuit breaker, timeouts, retries for idempotent calls only,
 * correlation id propagation and the internal key for /internal endpoints.
 */
@Injectable()
export class InternalHttp {
  constructor(@Inject(CONFIG) private readonly cfg: AppConfig) {}

  async call<T>(target: keyof AppConfig['serviceUrls'], method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, opts: { idempotencyKey?: string; timeoutMs?: number; retries?: number } = {}): Promise<T> {
    const url = this.cfg.serviceUrls[target] + path;
    const safeToRetry = method === 'GET' || !!opts.idempotencyKey;
    const exec = async (): Promise<T> => {
      let res: globalThis.Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            'content-type': 'application/json',
            'x-internal-key': this.cfg.internalApiKey,
            'x-correlation-id': currentContext()?.correlationId || '',
            ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {})
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(opts.timeoutMs || 5000)
        });
      } catch (e: any) {
        throw new UpstreamError(target, 0, { detail: `${target} did not respond (${e?.name || 'network error'}).` });
      }
      const text = await res.text();
      const data = text ? JSON.parse(text) : undefined;
      if (!res.ok) throw new UpstreamError(target, res.status, data);
      return data as T;
    };
    // The breaker is shared per target, so the request to run is passed on each fire() (never captured at creation).
    const cb = breaker(`http:${target}`, (run: () => Promise<unknown>) => run(), {
      // The breaker's own timeout must not be shorter than a caller's timeoutMs (publishing to a network can take ~20 s);
      // each fetch is still bounded by its own AbortSignal.timeout above.
      timeout: 60_000,
      // 4xx answers mean the dependency is healthy; they must not trip the breaker.
      errorFilter: (e: any) => e instanceof UpstreamError && e.status < 500
    });
    return retry(() => cb.fire(exec) as Promise<T>, {
      retries: safeToRetry ? opts.retries ?? 2 : 0,
      retryOn: (e: any) => !(e instanceof UpstreamError && e.status < 500) && !cb.opened
    }).catch((e: any) => {
      if (e?.code === 'EOPENBREAKER') throw new AppError(503, 'dependency_unavailable', `${target} is temporarily unavailable. Try again shortly.`);
      throw e;
    });
  }
}
