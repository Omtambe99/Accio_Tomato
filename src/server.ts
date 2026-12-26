import { createApp } from './app.js';
import { logger } from './common/logger.js';
import { pool } from './config/db.js';
import { env } from './config/env.js';
import { closeRedis } from './config/redis.js';
import { runMigrations } from './db/migrate.js';
import { dispatchQueue } from './modules/dispatch/dispatch.queue.js';

await runMigrations(env.DATABASE_URL);

const server = createApp().listen(env.PORT, (err?: Error) => {
  if (err) {
    logger.fatal({ err }, 'could not start the server');
    process.exit(1);
  }
  logger.info({ port: env.PORT, evalHooks: env.ENABLE_EVAL_HOOKS }, 'listening');
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  setTimeout(() => process.exit(1), 10_000).unref();
  await new Promise((resolve) => server.close(resolve));
  await dispatchQueue.close();
  await Promise.allSettled([pool.end(), closeRedis()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
