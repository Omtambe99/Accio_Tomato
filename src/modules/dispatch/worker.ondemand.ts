import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { afterCommit } from '../../common/background.js';
import { UnauthorizedError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { redis } from '../../config/redis.js';
import { OFFLINE_AFTER_MS, RIDERS_HEARTBEAT_KEY } from '../riders/riders.store.js';
import { dispatchQueue, offerTimeoutQueue } from './dispatch.queue.js';
import { startDispatchWorkers } from './dispatch.worker.js';
import { LEASE_KEY, WAKING_KEY, wakeWorker, workerToken } from './worker.wake.js';

const LEASE_MS = 15_000;
const CHECK_MS = 2_000;
const IDLE_MS = 15_000;
/** Hosts end a request after a few minutes. Before that, a new request takes over. */
const MAX_RUN_MS = 240_000;

let stopping = false;
/** Lets a running worker finish early when the process is shutting down. */
export function stopOnDemandWorker(): void {
  stopping = true;
}

/**
 * Open offers always count as work. Waiting orders count only while a rider is online: without one
 * nothing can happen, and running on would use up the host's free allowance.
 */
async function hasWork(): Promise<boolean> {
  const states = ['active', 'waiting', 'delayed'] as const;
  const [offers, orders] = await Promise.all([
    offerTimeoutQueue.getJobCountByTypes(...states),
    dispatchQueue.getJobCountByTypes(...states),
  ]);
  if (offers > 0) return true;
  if (orders === 0) return false;
  return (await redis.zcount(RIDERS_HEARTBEAT_KEY, Date.now() - OFFLINE_AFTER_MS, '+inf')) > 0;
}

async function runUntilIdle(onCheck: () => void): Promise<void> {
  const stopWorkers = startDispatchWorkers();
  const startedAt = Date.now();
  let busyAt = startedAt;
  try {
    while (!stopping && Date.now() - startedAt < MAX_RUN_MS && Date.now() - busyAt < IDLE_MS) {
      await new Promise((resolve) => setTimeout(resolve, CHECK_MS));
      try {
        await redis.pexpire(LEASE_KEY, LEASE_MS);
        if (await hasWork()) busyAt = Date.now();
      } catch (err) {
        logger.warn({ err }, 'on-demand worker could not check for work');
      }
      onCheck();
    }
  } finally {
    await stopWorkers();
  }
}

/** The request that is the worker. It answers at once and then stays open while there is work. */
export const onDemandWorker: RequestHandler = async (req, res) => {
  const given = Buffer.from(req.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${workerToken}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new UnauthorizedError();

  const owner = randomUUID();
  if (!(await redis.set(LEASE_KEY, owner, 'PX', LEASE_MS, 'NX'))) {
    res.json({ status: 'already_running' });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.write('started\n');
  logger.info('on-demand worker started');
  try {
    await runUntilIdle(() => res.write('.'));
  } catch (err) {
    logger.error({ err }, 'on-demand worker failed');
  }
  // Release first, then look again: an order queued in between either sees no lease or is seen here.
  await afterCommit(
    (async () => {
      if ((await redis.get(LEASE_KEY)) === owner) await redis.del(LEASE_KEY, WAKING_KEY);
      if (await hasWork()) await wakeWorker();
    })(),
  );
  logger.info('on-demand worker stopped');
  res.end('stopped\n');
};
