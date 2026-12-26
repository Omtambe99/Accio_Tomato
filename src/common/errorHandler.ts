import type { ErrorRequestHandler, RequestHandler } from 'express';
import { overloaded } from '../middlewares/loadShedding.js';
import {
  isConflict,
  isConnectionLost,
  isMissingReference,
  isPoolExhausted,
  isStatementTimeout,
  isUnstorableValue,
  neverRan,
} from '../db/errors.js';
import { AppError, NotFoundError, ValidationError } from './errors.js';
import { logger } from './logger.js';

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

/**
 * Separates database errors by what the caller should do: correct the request (4xx), or send the
 * same one again later (503). Anything else is a bug in this app and stays a 500.
 */
function fromDatabaseError(err: unknown): AppError | null {
  if (isUnstorableValue(err)) return new ValidationError([], 'The request contains a value that cannot be stored');
  if (isMissingReference(err)) {
    return new AppError(409, 'REFERENCE_NOT_FOUND', 'The request refers to something that no longer exists');
  }
  if (isPoolExhausted(err)) return overloaded();
  if (neverRan(err) || isConnectionLost(err) || isConflict(err) || isStatementTimeout(err)) {
    return new AppError(503, 'TEMPORARILY_UNAVAILABLE', 'The database is not available right now. Try again in a moment.');
  }
  return null;
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  let appError = err instanceof AppError ? err : (fromHttpError(err) ?? fromDatabaseError(err));
  if (appError?.status === 503) {
    logger.warn({ err, method: req.method, path: req.path }, 'temporarily unavailable');
    res.set('Retry-After', '1');
  }
  if (!appError) {
    logger.error({ err, method: req.method, path: req.path }, 'unhandled error');
    appError = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  res.status(appError.status).json(appError.toBody());
};
