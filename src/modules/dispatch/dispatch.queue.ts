import { type JobsOptions, Queue } from 'bullmq';
import { logger } from '../../common/logger.js';
import { env } from '../../config/env.js';
import { redisBullmq } from '../../config/redis.js';
import { wakeWorker } from './worker.wake.js';

export type DispatchJob = { orderId: string };
export type OfferTimeoutJob = { offerId: string; orderId: string; riderId: string };

const ADD_TIMEOUT_MS = 2_000;

const defaultJobOptions: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 500 },
  // A finished job keeps its id reserved, which would block queueing the same step again.
  removeOnComplete: true,
  removeOnFail: true,
};

export const dispatchQueue = new Queue<DispatchJob>('dispatch-queue', { connection: redisBullmq, defaultJobOptions });
export const offerTimeoutQueue = new Queue<OfferTimeoutJob>('offer-timeout-queue', {
  connection: redisBullmq,
  defaultJobOptions,
});
for (const queue of [dispatchQueue, offerTimeoutQueue]) {
  queue.on('error', (err) => logger.error({ err, queue: queue.name }, 'queue error'));
}

/** BullMQ waits for Redis to come back. A request should not. */
async function withinTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The job queue did not answer in time')), ADD_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks the worker to find a rider. `offersSoFar` makes the job id unique per step, so queueing
 * the same step twice does nothing, while the step after a timed-out offer still gets its own job.
 */
export async function enqueueDispatch(orderId: string, offersSoFar = 0): Promise<void> {
  await withinTimeout(
    dispatchQueue.add('dispatch-order', { orderId }, { jobId: `dispatch-${orderId}-${offersSoFar}` }),
  );
  await wakeWorker();
}

const timeoutJobId = (offerId: string) => `offer-${offerId}`;

export async function scheduleOfferTimeout(job: OfferTimeoutJob): Promise<void> {
  await withinTimeout(
    offerTimeoutQueue.add('expire-offer', job, { jobId: timeoutJobId(job.offerId), delay: env.OFFER_TIMEOUT_MS }),
  );
}

export async function cancelOfferTimeout(offerId: string): Promise<void> {
  await withinTimeout(offerTimeoutQueue.remove(timeoutJobId(offerId)));
}
