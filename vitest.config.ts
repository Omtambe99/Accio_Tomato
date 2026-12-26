import { defineConfig } from 'vitest/config';

// A separate database and Redis index, so tests never touch development data.
const env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:5432/tomato_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/15',
  JWT_SECRET: 'test-secret-that-is-at-least-32-chars',
  ENABLE_EVAL_HOOKS: 'true',
  RATE_LIMIT_MAX_PER_MIN: '0',
  RATE_LIMIT_AUTH_PER_MIN: '0',
  RATE_LIMIT_SUPPORT_PER_MIN: '5',
  PAYMENT_WEBHOOK_SECRET: 'whsec_test',
  OFFER_TIMEOUT_MS: '1500',
  GEMINI_API_KEY: '',
  GROQ_API_KEY: '',
};

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: 'tests/globalSetup.ts',
    env,
    testTimeout: 20_000,
    // Dispatch workers started by one file would pick up orders created by another.
    fileParallelism: false,
  },
});
