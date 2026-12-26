export type RetryOptions = {
  /** How often to try in total, including the first time. */
  attempts: number;
  /** The longest first pause. It doubles after every attempt, up to `maxMs`. */
  baseMs: number;
  maxMs: number;
  /** Whether trying again can help. Any other error is thrown at once. */
  isTransient: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, waitMs: number) => void;
};

/**
 * Runs `task` again after transient errors, with exponential backoff.
 *
 * Each pause is a random time up to the limit ("full jitter"), so callers that failed together do
 * not all come back together. `task` must be safe to run more than once.
 */
export async function retry<T>(task: () => Promise<T>, options: RetryOptions): Promise<T> {
  const { attempts, baseMs, maxMs, isTransient, onRetry } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (err) {
      if (attempt >= attempts || !isTransient(err)) throw err;
      const waitMs = Math.round(Math.random() * Math.min(maxMs, baseMs * 2 ** (attempt - 1)));
      onRetry?.(err, attempt, waitMs);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
