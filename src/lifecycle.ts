import { logger } from './common/logger.js';
import { retry } from './common/retry.js';
import { pool } from './config/db.js';
import { env } from './config/env.js';
import { closeRedis } from './config/redis.js';
import { isConnectionLost, neverRan } from './db/errors.js';
import { runMigrations } from './db/migrate.js';
import { dispatchQueue, offerTimeoutQueue } from './modules/dispatch/dispatch.queue.js';

const FORCE_EXIT_MS = 10_000;

/**
 * What every process does before it starts working. Waits up to about half a minute for a database
 * that is still starting. A wrong password or a failing migration ends the process at once.
 */
export async function prepare(): Promise<void> {
  try {
    await retry(() => runMigrations(env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL), {
      attempts: 10,
      baseMs: 500,
      maxMs: 5_000,
      isTransient: (err) => neverRan(err) || isConnectionLost(err),
      onRetry: (err, attempt, waitMs) => logger.warn({ err, attempt, waitMs }, 'database not ready, trying again'),
    });
  } catch (err) {
    logger.fatal({ err }, 'could not prepare the database, stopping');
    process.exit(1);
  }
}

/** On SIGTERM or SIGINT, runs `stop`, then closes the shared connections and exits. */
export function onShutdown(stop: () => Promise<void>): void {
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    setTimeout(() => process.exit(1), FORCE_EXIT_MS).unref();
    await stop();
    await Promise.all([dispatchQueue.close(), offerTimeoutQueue.close()]);
    await Promise.allSettled([pool.end(), closeRedis()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
