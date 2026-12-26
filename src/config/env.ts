import { z } from 'zod';

const DEV_JWT_SECRET = 'dev-only-secret-change-me-in-production';

const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: z.coerce.number().int().min(1).default(20),
    REDIS_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32),
    JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 3600),
    ENABLE_EVAL_HOOKS: flag,
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_AUTH_PER_MINUTE: z.coerce.number().int().positive().default(60),
    RATE_LIMIT_ORDERS_PER_MINUTE: z.coerce.number().int().positive().default(600),
  })
  .refine((e) => e.NODE_ENV !== 'production' || e.JWT_SECRET !== DEV_JWT_SECRET, {
    path: ['JWT_SECRET'],
    message: 'The example secret is public. Set a private one in production.',
  });

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment (see .env.example):\n${z.prettifyError(parsed.error)}`);
}

export const env = parsed.data;
