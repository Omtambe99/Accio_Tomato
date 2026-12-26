import type { RequestHandler } from 'express';
import { AppError } from '../common/errors.js';
import { pool } from '../config/db.js';
import { env } from '../config/env.js';

export const overloaded = () => new AppError(503, 'OVERLOADED', 'The service is very busy. Try again in a moment.');

/**
 * Turns new work away while too many requests already wait for a database connection.
 *
 * Mounted on work that can wait, such as placing or reading an order. Payments, status changes and
 * offers are never turned away here, so orders already in progress keep moving during a spike.
 */
export const shedWhenBusy: RequestHandler = (_req, res, next) => {
  if (pool.waitingCount >= env.MAX_DB_QUEUE) {
    res.set('Retry-After', '1');
    throw overloaded();
  }
  next();
};
