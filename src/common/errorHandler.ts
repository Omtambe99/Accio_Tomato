import type { ErrorRequestHandler, RequestHandler } from 'express';
import { overloaded } from '../middlewares/loadShedding.js';
import { AppError, NotFoundError } from './errors.js';
import { logger } from './logger.js';

/** What pg-pool throws when it could not hand out a connection. It has no error code. */
const POOL_TIMEOUT = 'timeout exceeded when trying to connect';

export const notFoundHandler: RequestHandler = (req) => {
  throw new NotFoundError(`No route for ${req.method} ${req.path}`, 'ROUTE_NOT_FOUND');
};

/** Translates errors raised by Express and its body parser, which carry `status` and `type`. */
function fromHttpError(err: unknown): AppError | null {
  if (!(err instanceof Error)) return null;
  const { status, type } = err as Error & { status?: unknown; type?: unknown };
  if (type === 'entity.parse.failed') return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
  if (type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new AppError(status, 'BAD_REQUEST', 'The request could not be read');
  }
  return null;
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  let appError = err instanceof AppError ? err : fromHttpError(err);
  if (!appError && err instanceof Error && err.message === POOL_TIMEOUT) {
    logger.warn({ method: req.method, path: req.path }, 'no database connection became free in time');
    res.set('Retry-After', '1');
    appError = overloaded();
  }
  if (!appError) {
    logger.error({ err, method: req.method, path: req.path }, 'unhandled error');
    appError = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  res.status(appError.status).json(appError.toBody());
};
