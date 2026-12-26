// Runs only the dispatch workers, for hosts where the web server can be stopped while idle.
// The web server then runs with RUN_WORKERS=false.
import { createServer } from 'node:http';
import { logger } from './common/logger.js';
import { env } from './config/env.js';
import { onShutdown, prepare } from './lifecycle.js';
import { startDispatchWorkers } from './modules/dispatch/dispatch.worker.js';

await prepare();

const stopWorkers = startDispatchWorkers();
// Answers liveness probes. It shows that the process responds, not that Postgres or Redis are up:
// restarting the worker would not repair those.
const probe = createServer((_req, res) => res.end('ok')).listen(env.PORT);
logger.info('dispatch workers started');

onShutdown(async () => {
  probe.close();
  await stopWorkers();
});
