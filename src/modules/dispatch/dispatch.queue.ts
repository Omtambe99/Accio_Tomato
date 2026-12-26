import { Queue } from 'bullmq';
import { logger } from '../../common/logger.js';
import { redisBullmq } from '../../config/redis.js';

export const DISPATCH_QUEUE = 'dispatch';
export type DispatchJob = { orderId: string };

const ENQUEUE_TIMEOUT_MS = 2_000;

export const dispatchQueue = new Queue<DispatchJob>(DISPATCH_QUEUE, {
  connection: redisBullmq,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 500 },
    removeOnComplete: true,
    removeOnFail: 1_000,
  },
});
dispatchQueue.on('error', (err) => logger.error({ err }, 'dispatch queue error'));

/**
 * Hands a READY order to the dispatch worker. Call it after the status change commits.
 *
 * Never throws: the order is already READY, so failing the request would mislead the caller.
 * The job id stops the same order from being queued twice.
 */
export async function enqueueDispatch(orderId: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      dispatchQueue.add('dispatch-order', { orderId }, { jobId: `dispatch-${orderId}` }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    logger.error({ err, orderId }, 'could not enqueue dispatch');
  } finally {
    clearTimeout(timer);
  }
}
