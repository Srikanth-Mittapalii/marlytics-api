import { CallHandler, ExecutionContext, Inject, Injectable, NestInterceptor, OnModuleInit } from '@nestjs/common';
import { Collection, MongoServerError } from 'mongodb';
import { from, Observable, of, switchMap, tap, catchError, throwError } from 'rxjs';
import type { Request, Response } from 'express';
import { AppError } from './errors';
import { sha256 } from './crypto';
import { MONGO, MongoService } from './mongo';

interface IdemDoc { _id: string; requestHash: string; state: 'in_progress' | 'done'; status?: number; body?: unknown; createdAt: Date }

const KEY_FORMAT = /^[A-Za-z0-9_-]{8,128}$/;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Idempotency-Key support for unsafe methods (Stripe-style).
 * The same key with the same body returns the stored response; with a different body it is rejected (422);
 * while the first request is still running, a retry gets 409. Keys expire after 24 hours.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor, OnModuleInit {
  private readonly col: Collection<IdemDoc>;
  constructor(@Inject(MONGO) mongo: MongoService) {
    this.col = mongo.collection<IdemDoc>('idempotency_keys');
  }

  async onModuleInit() {
    await this.col.createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 });
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request & { user?: { id: string }; workspaceId?: string }>();
    const res = context.switchToHttp().getResponse<Response>();
    const key = req.headers['idempotency-key'];
    if (!UNSAFE.has(req.method) || key === undefined) return next.handle();
    if (typeof key !== 'string' || !KEY_FORMAT.test(key)) return throwError(() => new AppError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 8-128 characters of letters, digits, - or _.'));

    const scope = [req.user?.id || 'anon', req.workspaceId || '-', req.method, req.route?.path || req.path, key].join('|');
    const id = sha256(scope);
    const requestHash = sha256(JSON.stringify(req.body ?? {}));

    return from(this.col.insertOne({ _id: id, requestHash, state: 'in_progress', createdAt: new Date() }).then(() => null).catch(async (e) => {
      if (!(e instanceof MongoServerError && e.code === 11000)) throw e;
      return this.col.findOne({ _id: id });
    })).pipe(
      switchMap((existing) => {
        if (existing) {
          if (existing.requestHash !== requestHash) throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request body.');
          if (existing.state === 'in_progress') throw new AppError(409, 'request_in_progress', 'The original request is still being processed. Retry shortly.');
          res.status(existing.status || 200).setHeader('Idempotent-Replayed', 'true');
          return of(existing.body);
        }
        return next.handle().pipe(
          tap((body) => { void this.col.updateOne({ _id: id }, { $set: { state: 'done', status: res.statusCode, body } }); }),
          catchError((err) => from(this.col.deleteOne({ _id: id })).pipe(switchMap(() => throwError(() => err))))
        );
      })
    );
  }
}
