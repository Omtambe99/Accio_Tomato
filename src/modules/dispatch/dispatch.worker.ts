import { DelayedError, Worker } from 'bullmq';
import { repeat } from '../../common/background.js';
import { logger } from '../../common/logger.js';
import { env } from '../../config/env.js';
import { redisBullmq } from '../../config/redis.js';
import { sweepOfflineRiders } from '../riders/riders.store.js';
import { type DispatchJob, dispatchQueue, type OfferTimeoutJob, offerTimeoutQueue } from './dispatch.queue.js';
import { recoverDispatch } from './dispatch.recovery.js';
import { dispatchOrder } from './dispatch.service.js';
import { expireOffer } from './offers.service.js';

const RETRY_BASE_MS = 1_000;
const retryLimitMs = (waitedMs: number) => (waitedMs < 120_000 ? 4_000 : waitedMs < 600_000 ? 15_000 : 120_000);
const SWEEP_MS = 5_000;

/** Starts dispatching in this process. Returns a function that finishes running jobs and stops. */
export function startDispatchWorkers(): () => Promise<void> {
  const dispatcher = new Worker<DispatchJob>(
    dispatchQueue.name,
    async (job, token) => {
      if ((await dispatchOrder(job.data.orderId)) !== 'no-rider') return;
      // Try again in 1 s, 2 s, then every 4 s, until a rider is free or the order is cancelled.
      // Orders that have waited for long are tried less often, so forgotten ones cost little.
      // The random part spreads out orders that became READY together, so they do not retry in step.
      const wait = Math.min(retryLimitMs(Date.now() - job.timestamp), RETRY_BASE_MS * 2 ** Math.min(20, job.attemptsStarted - 1)) * (0.75 + Math.random() / 2);
      await job.moveToDelayed(Date.now() + Math.round(wait), token);
      throw new DelayedError();
    },
    { connection: redisBullmq, concurrency: env.DISPATCH_CONCURRENCY },
  );
  const timeouts = new Worker<OfferTimeoutJob>(offerTimeoutQueue.name, (job) => expireOffer(job.data.offerId), {
    connection: redisBullmq,
    concurrency: env.DISPATCH_CONCURRENCY,
  });
  for (const worker of [dispatcher, timeouts]) {
    worker.on('error', (err) => logger.error({ err, queue: worker.name }, 'worker error'));
    worker.on('failed', (job, err) => logger.error({ err, queue: worker.name, job: job?.data }, 'job failed'));
  }

  const stopSweep = repeat('offline-riders', SWEEP_MS, async () => {
    const offline = await sweepOfflineRiders();
    if (offline.length > 0) logger.info({ count: offline.length }, 'riders went offline');
  });
  const stopRecovery = repeat('dispatch-recovery', SWEEP_MS, recoverDispatch);

  return async () => {
    await Promise.all([dispatcher.close(), timeouts.close(), stopSweep(), stopRecovery()]);
  };
}
