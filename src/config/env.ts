import { z } from 'zod';

const DEV_JWT_SECRET = 'dev-only-secret-change-me-in-production';

const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

/** Requests per minute for one caller. 0 turns the limit off. */
const rateLimit = (perMinute: number) => z.coerce.number().int().min(0).default(perMinute);

/** An empty value, as in .env.example, counts as not set. */
const optionalSecret = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.string().min(1),
    /** A direct address for migrations, when DATABASE_URL goes through a transaction pooler. */
    DATABASE_URL_UNPOOLED: optionalSecret,
    DB_POOL_MAX: z.coerce.number().int().min(1).default(20),
    MAX_STREAMS: z.coerce.number().int().min(1).default(5000),
    MAX_DB_QUEUE: z.coerce.number().int().min(1).default(1000),
    REDIS_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32),
    JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 3600),
    ENABLE_EVAL_HOOKS: flag,
    /** "on-demand" runs them only while there is work, for hosts that pause idle servers. */
    RUN_WORKERS: z.enum(['true', 'false', 'on-demand']).default('true'),
    PUBLIC_URL: z.url().optional(),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    RATE_LIMIT_MAX_PER_MIN: rateLimit(6000),
    RATE_LIMIT_AUTH_PER_MIN: rateLimit(60),
    RATE_LIMIT_SUPPORT_PER_MIN: rateLimit(20),
    PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
    WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().positive().default(300),
    OFFER_TIMEOUT_MS: z.coerce.number().int().min(100).default(30_000),
    DISPATCH_CONCURRENCY: z.coerce.number().int().min(1).default(10),
    GEMINI_API_KEY: optionalSecret,
    GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
    GROQ_API_KEY: optionalSecret,
    GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
  })
  .refine((e) => e.RUN_WORKERS !== 'on-demand' || e.PUBLIC_URL, {
    path: ['PUBLIC_URL'],
    message: 'Needed when RUN_WORKERS is "on-demand", because the app calls itself.',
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
