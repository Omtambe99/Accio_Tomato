import { createHmac } from 'node:crypto';
import { retry } from '../../common/retry.js';
import { env } from '../../config/env.js';
import { redis } from '../../config/redis.js';
import { WAITING_ORDERS_KEY } from './waiting.js';

export const WORKER_PATH = '/internal/worker';
/** Held by the running worker and renewed every few seconds. */
export const LEASE_KEY = 'worker:lease';
export const WAKING_KEY = 'worker:waking';
const WAKING_MS = 15_000;
const CALL_TIMEOUT_MS = 4_000;
const NUDGE_EVERY_MS = 2_000;

/** Proves that a call to the worker route comes from this app. Derived, so there is no extra secret to set. */
export const workerToken = createHmac('sha256', env.JWT_SECRET).update('on-demand-worker').digest('hex');

/**
 * Starts the on-demand worker if it is not running, by calling this app's own worker route. That
 * request stays open while there is work, which keeps the host from pausing the process.
 * Does nothing in the other worker modes.
 */
export async function wakeWorker(): Promise<void> {
  if (env.RUN_WORKERS !== 'on-demand') return;
  if (await redis.exists(LEASE_KEY)) return;
  if (!(await redis.set(WAKING_KEY, 1, 'PX', WAKING_MS, 'NX'))) return;
  try {
    await retry(callWorkerRoute, {
      attempts: 3,
      baseMs: 200,
      maxMs: 1_000,
      isTransient: (err) => !(err instanceof WorkerRefused),
    });
  } catch (err) {
    await redis.del(WAKING_KEY); // so that the next ping or offer poll can try again
    throw err;
  }
}

/** The route answered with a 4xx. The same call would get the same answer. */
class WorkerRefused extends Error {}

async function callWorkerRoute(): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CALL_TIMEOUT_MS);
  try {
    // Resolves when the worker has started, because it sends its headers first.
    const response = await fetch(new URL(WORKER_PATH, env.PUBLIC_URL), {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerToken}` },
      signal: abort.signal,
    });
    if (!response.ok) {
      const message = `The worker route returned ${response.status}`;
      throw response.status < 500 ? new WorkerRefused(message) : new Error(message);
    }
    // Keep the connection open until the worker ends, without waiting for it here.
    response.text().catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
}

let lastNudge = 0;

/** Called when riders are active: restarts the worker if orders still wait for one. */
export async function nudgeWorker(): Promise<void> {
  if (env.RUN_WORKERS !== 'on-demand' || Date.now() - lastNudge < NUDGE_EVERY_MS) return;
  lastNudge = Date.now();
  if ((await redis.zcard(WAITING_ORDERS_KEY)) > 0) await wakeWorker();
}
