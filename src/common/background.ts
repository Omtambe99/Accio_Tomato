import { logger } from './logger.js';

/**
 * Waits for work that follows a committed change: Redis copies, events, queue jobs.
 * A failure is logged, not thrown, because the change itself has already happened.
 */
export async function afterCommit(...tasks: Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === 'rejected') logger.error({ err: result.reason }, 'follow-up work failed');
  }
}

/** Repeats `task` until the returned function is called. A run never overlaps the previous one. */
export function repeat(name: string, intervalMs: number, task: () => Promise<unknown>): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const schedule = () => {
    timer = setTimeout(() => {
      running = task()
        .catch((err: unknown) => logger.error({ err, task: name }, 'background task failed'))
        .then(() => {
          if (!stopped) schedule();
        });
    }, intervalMs);
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
