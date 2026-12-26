import type { Request, RequestHandler } from 'express';
import { AppError } from '../common/errors.js';
import { logger } from '../common/logger.js';
import { env } from '../config/env.js';
import { redis } from '../config/redis.js';
import { currentUser } from '../modules/auth/auth.middleware.js';

// Token bucket. Runs atomically in Redis and uses its clock, so all instances share one budget.
const TAKE_TOKEN = `
local capacity = tonumber(ARGV[1])
local per_ms = capacity / 60000
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(bucket[1]) or capacity
local at = tonumber(bucket[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - at) * per_ms)
local allowed = 0
local wait_ms = 0
if tokens >= 1 then
  allowed = 1
  tokens = tokens - 1
else
  wait_ms = math.ceil((1 - tokens) / per_ms)
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
redis.call('PEXPIRE', KEYS[1], 60000)
return { allowed, math.floor(tokens), wait_ms }`;

type Options = { scope: string; perMinute: number; caller?: (req: Request) => string };

/** Limits each caller to `perMinute`, with bursts up to that size. Open when Redis is down. */
export function rateLimiter({ scope, perMinute, caller }: Options): RequestHandler {
  return async (req, res, next) => {
    if (perMinute === 0) return next();
    const key = `ratelimit:${scope}:${caller?.(req) ?? req.ip}`;
    let result: [number, number, number];
    try {
      result = (await redis.eval(TAKE_TOKEN, 1, key, perMinute)) as [number, number, number];
    } catch (err) {
      logger.warn({ err, scope }, 'rate limiter unavailable');
      return next();
    }
    const [allowed, remaining, waitMs] = result;
    res.set('X-RateLimit-Limit', String(perMinute));
    res.set('X-RateLimit-Remaining', String(remaining));
    if (!allowed) {
      const retryAfter = Math.ceil(waitMs / 1000);
      res.set('Retry-After', String(retryAfter));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Try again later.', [
        { retry_after_seconds: retryAfter },
      ]);
    }
    next();
  };
}

const callerId = (req: Request) => currentUser(req).id;

/** The generous general limit, for routes behind `requireAuth`. */
export const actorLimit = rateLimiter({ scope: 'actor', perMinute: env.RATE_LIMIT_MAX_PER_MIN, caller: callerId });

/** Support questions may call a paid model, so they are limited more tightly. */
export const supportLimit = rateLimiter({
  scope: 'support',
  perMinute: env.RATE_LIMIT_SUPPORT_PER_MIN,
  caller: callerId,
});
