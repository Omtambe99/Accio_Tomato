import { createServer } from 'node:http';
import { createApp } from './app.js';
import { logger } from './common/logger.js';
import { env } from './config/env.js';
import { onShutdown, prepare } from './lifecycle.js';
import { startDispatchWorkers } from './modules/dispatch/dispatch.worker.js';
import { stopOnDemandWorker } from './modules/dispatch/worker.ondemand.js';
import { attachWebSocket } from './modules/tracking/tracking.ws.js';

await prepare();

const server = createServer(createApp());
const closeWebSockets = attachWebSocket(server);
server.on('error', (err) => {
  logger.fatal({ err }, 'server error');
  process.exit(1);
});
const stopWorkers = env.RUN_WORKERS === 'true' ? startDispatchWorkers() : undefined;
// Longer than the 60 s that load balancers usually keep a connection, so they never reuse a closed one.
server.keepAliveTimeout = 65_000;
// A client that sends its request very slowly may not hold a connection open for long.
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
// Node queues 511 new connections by default and refuses the rest, which a spike exceeds.
server.listen({ port: env.PORT, backlog: 4096 }, () =>
  logger.info({ port: env.PORT, evalHooks: env.ENABLE_EVAL_HOOKS, workers: env.RUN_WORKERS }, 'listening'),
);

onShutdown(async () => {
  stopOnDemandWorker();
  const closed = new Promise((resolve) => server.close(resolve));
  closeWebSockets();
  // Tracking streams never end by themselves, so after a moment for normal requests, cut them.
  setTimeout(() => server.closeAllConnections(), 2_000).unref();
  await Promise.all([closed, stopWorkers?.()]);
});
