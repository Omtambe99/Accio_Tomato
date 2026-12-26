import { defineConfig } from 'vitest/config';

// A separate database and Redis index, so tests never touch development data.
const env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@127.0.0.1:5432/tomato_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/15',
  JWT_SECRET: 'test-secret-that-is-at-least-32-chars',
  ENABLE_EVAL_HOOKS: 'true',
  RATE_LIMIT_AUTH_PER_MINUTE: '100000',
  RATE_LIMIT_ORDERS_PER_MINUTE: '100000',
};

export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], globalSetup: 'tests/globalSetup.ts', env, testTimeout: 20_000 },
});
