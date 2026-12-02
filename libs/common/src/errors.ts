import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MongoServerError } from 'mongodb';
import { logger } from './logger';
import { currentContext } from './context';

/** Application errors are rendered as RFC 7807 problem+json with a stable machine-readable `code`. */
export class AppError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly extras: Record<string, unknown> = {}) {
    super(message);
  }
}
export const NotFound = (what: string) => new AppError(404, 'not_found', `${what} was not found.`);
export const Conflict = (code: string, message: string, extras: Record<string, unknown> = {}) => new AppError(409, code, message, extras);
export const Forbidden = (message = 'You do not have permission to do this.') => new AppError(403, 'forbidden', message);
export const Unauthorized = (message = 'Sign in again to continue.') => new AppError(401, 'unauthorized', message);
export const BadRequest = (code: string, message: string, extras: Record<string, unknown> = {}) => new AppError(400, code, message, extras);
export const Unprocessable = (code: string, message: string, extras: Record<string, unknown> = {}) => new AppError(422, code, message, extras);

const TITLES: Record<number, string> = { 400: 'Bad request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found', 409: 'Conflict', 413: 'Payload too large', 422: 'Unprocessable entity', 429: 'Too many requests', 500: 'Internal server error', 503: 'Service unavailable' };

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'internal_error';
    let detail = 'Something went wrong on our side. The error has been logged.';
    let extras: Record<string, unknown> = {};

    if (exception instanceof AppError) {
      status = exception.status; code = exception.code; detail = exception.message; extras = exception.extras;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse() as any;
      code = status === 400 ? 'validation_failed' : (TITLES[status] || 'error').toLowerCase().replace(/\s+/g, '_');
      if (Array.isArray(body?.message)) { detail = 'Some fields are invalid.'; extras = { errors: body.message }; }
      else detail = typeof body === 'string' ? body : body?.message || exception.message;
    } else if (exception instanceof MongoServerError && exception.code === 11000) {
      status = 409; code = 'duplicate'; detail = 'A record with the same unique value already exists.';
    } else if ((exception as any)?.type === 'entity.too.large') {
      status = 413; code = 'payload_too_large'; detail = 'The request body is too large.';
    } else if ((exception as any)?.type === 'entity.parse.failed') {
      status = 400; code = 'malformed_json'; detail = 'The request body is not valid JSON.';
    }

    const correlationId = currentContext()?.correlationId || (req as any).id;
    if (status >= 500) logger().error({ err: exception, path: req.path }, 'unhandled error');
    else logger().debug({ status, code, path: req.path }, 'request rejected');

    if (res.headersSent) return;
    res.status(status).type('application/problem+json').json({
      type: `https://docs.marlytics.app/errors/${code}`,
      title: TITLES[status] || 'Error',
      status,
      code,
      detail,
      instance: req.originalUrl,
      correlationId,
      ...extras
    });
  }
}
