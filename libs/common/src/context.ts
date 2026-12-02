import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../../contracts/src';

export interface RequestContext {
  correlationId: string;
  userId?: string;
  userName?: string;
  workspaceId?: string;
  role?: Role;
}

export const als = new AsyncLocalStorage<RequestContext>();
export const currentContext = (): RequestContext | undefined => als.getStore();

const SAFE_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Accepts a caller's correlation id only if it is well-formed, so it cannot be used for log injection. */
export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers['x-correlation-id'];
  const id = typeof incoming === 'string' && SAFE_ID.test(incoming) ? incoming : randomUUID();
  (req as any).id = id;
  res.setHeader('x-correlation-id', id);
  als.run({ correlationId: id }, next);
}

export function runWithContext<T>(context: RequestContext, fn: () => Promise<T>): Promise<T> {
  return als.run(context, fn);
}
