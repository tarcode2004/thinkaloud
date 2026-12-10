import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodType } from 'zod';

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

export const notFound = (what = 'Not found') => new HttpError(404, what);

/** Wrap async handlers so thrown errors reach the error middleware. (Express 5 does this natively, kept for clarity.) */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

export function parse<T>(schema: ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, 'Invalid request', r.error.issues);
  return r.data;
}

export function errorMiddleware(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, details: err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'Invalid request', details: err.issues });
    return;
  }
  // Errors raised by Express middleware (body-parser: malformed JSON 400, body too large 413, unsupported
  // charset 415; send/static: 404) are http-errors with a 4xx status and `expose: true`. They are the
  // client's fault, not a 500. (Other libraries' errors that merely have a `.status`, like an upstream
  // API's 401, must not be relayed as ours.)
  const status = clientErrorStatus(err);
  if (status) {
    res.status(status).json({ error: status === 413 ? 'Request body is too large' : status === 400 ? 'Malformed request body' : status === 404 ? 'Not found' : 'Invalid request' });
    return;
  }
  console.error(err);
  // Internal messages (SQL errors, file paths) stay in the server log in production.
  res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Internal error' : err instanceof Error ? err.message : 'Internal error' });
}

function clientErrorStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { status?: unknown; statusCode?: unknown; expose?: unknown };
  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : 0;
  return e.expose === true && Number.isInteger(status) && status >= 400 && status < 500 ? status : null;
}
