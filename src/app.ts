import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { errorHandler, notFoundHandler } from './common/errorHandler.js';
import { logger } from './common/logger.js';
import { pool } from './config/db.js';
import { env } from './config/env.js';
import { redis } from './config/redis.js';
import { buildOpenApi } from './docs/openapi.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { onDemandWorker } from './modules/dispatch/worker.ondemand.js';
import { WORKER_PATH } from './modules/dispatch/worker.wake.js';
import { evalRouter } from './modules/eval/eval.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { ridersRouter } from './modules/riders/riders.routes.js';
import { supportRouter } from './modules/support/support.routes.js';

export function createApp({ evalHooks = env.ENABLE_EVAL_HOOKS } = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use((req, res, next) => {
    // The id a proxy already chose, or a new one, so one request can be found in all logs.
    const requestId = req.get('x-vercel-id') ?? randomUUID();
    res.set('X-Request-Id', requestId);
    const startedAt = performance.now();
    res.on('finish', () => {
      const ms = Math.round(performance.now() - startedAt);
      logger.info({ method: req.method, path: req.originalUrl.split('?')[0], status: res.statusCode, ms, requestId }, 'request');
    });
    next();
  });
  app.use('/api/payments', paymentsRouter()); // reads the raw body, so it comes before the JSON parser
  app.use(express.json());
  app.use(cookieParser());

  app.get('/', (_req, res) => {
    res.sendFile(fileURLToPath(new URL('./home/index.html', import.meta.url)));
  });

  app.get('/health', async (_req, res) => {
    // Without a limit, a dead database would keep the health check waiting instead of failing it.
    const tooSlow = new Promise((_, reject) => setTimeout(() => reject(new Error('too slow')), 3_000).unref());
    const [postgres, redisCheck] = await Promise.allSettled([
      Promise.race([pool.query('SELECT 1'), tooSlow]),
      Promise.race([redis.ping(), tooSlow]),
    ]);
    const checks = { postgres: postgres.status === 'fulfilled', redis: redisCheck.status === 'fulfilled' };
    const healthy = checks.postgres && checks.redis;
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', checks });
  });

  const openapi = buildOpenApi({ evalHooks });
  app.get('/openapi.json', (_req, res) => {
    res.json(openapi);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));

  app.use('/api/auth', authRouter());
  app.use('/api/orders', ordersRouter());
  app.use('/api/riders', ridersRouter());
  app.use('/api/support', supportRouter());
  if (env.RUN_WORKERS === 'on-demand') app.post(WORKER_PATH, onDemandWorker);
  if (evalHooks) app.use('/api/eval', evalRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
