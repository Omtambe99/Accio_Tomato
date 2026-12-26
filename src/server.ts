import { createServer } from 'node:http';
import { createApp } from './app.js';
import { logger } from './common/logger.js';
import { pool } from './config/db.js';
import { env } from './config/env.js';
import { closeRedis } from './config/redis.js';
import { runMigrations } from './db/migrate.js';
import { dispatchQueue, offerTimeoutQueue } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorkers } from './modules/dispatch/dispatch.worker.js';
import { attachWebSocket } from './modules/tracking/tracking.ws.js';

await runMigrations(env.DATABASE_URL);

const server = createServer(createApp());
const closeWebSockets = attachWebSocket(server);
server.on('error', (err) => {
  logger.fatal({ err }, 'server error');
  process.exit(1);
});
const stopWorkers = startDispatchWorkers();
server.listen(env.PORT, () => logger.info({ port: env.PORT, evalHooks: env.ENABLE_EVAL_HOOKS }, 'listening'));

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  setTimeout(() => process.exit(1), 10_000).unref();
  const closed = new Promise((resolve) => server.close(resolve));
  closeWebSockets();
  // Tracking streams never end by themselves, so after a moment for normal requests, cut them.
  setTimeout(() => server.closeAllConnections(), 2_000).unref();
  await Promise.all([closed, stopWorkers()]);
  await Promise.all([dispatchQueue.close(), offerTimeoutQueue.close()]);
  await Promise.allSettled([pool.end(), closeRedis()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
