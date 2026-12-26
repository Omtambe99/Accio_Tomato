import type { Request, RequestHandler } from 'express';
import { AppError } from '../common/errors.js';
import { logger } from '../common/logger.js';
import { redis } from '../config/redis.js';

// INCR and PEXPIRE in one step, so a crash between them cannot leave a counter without an expiry.
const HIT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('PTTL', KEYS[1]) }`;

type Options = { scope: string; limit: number; windowMs?: number; caller?: (req: Request) => string };

/** Fixed-window limiter shared by all instances. Lets requests through when Redis is unavailable. */
export function rateLimiter({ scope, limit, windowMs = 60_000, caller }: Options): RequestHandler {
  return async (req, res, next) => {
    const key = `ratelimit:${scope}:${caller?.(req) ?? req.ip}`;
    let count: number;
    let ttlMs: number;
    try {
      [count, ttlMs] = (await redis.eval(HIT, 1, key, windowMs)) as [number, number];
    } catch (err) {
      logger.warn({ err, scope }, 'rate limiter unavailable');
      return next();
    }
    res.set('RateLimit-Limit', String(limit));
    res.set('RateLimit-Remaining', String(Math.max(0, limit - count)));
    if (count > limit) {
      res.set('Retry-After', String(Math.ceil(ttlMs / 1000)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
    }
    next();
  };
}
