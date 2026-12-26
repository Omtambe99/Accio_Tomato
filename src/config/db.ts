import pg from 'pg';
import { logger } from '../common/logger.js';
import { retry } from '../common/retry.js';
import { isConflict, isConnectionLost, neverRan } from '../db/errors.js';
import { env } from './env.js';

// NUMERIC arrives as a string by default. Ours are money up to 10^10 with two decimals,
// which a double represents exactly enough to round-trip.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  connectionTimeoutMillis: 10_000,
});

// Without a listener, an idle connection dropping would crash the process.
pool.on('error', (err) => logger.error({ err }, 'idle postgres connection failed'));

export type Db = pg.Pool | pg.PoolClient;

/** Set on errors after which the transaction was certainly rolled back, so it can run again. */
const rolledBack = new WeakSet<Error>();

/**
 * Runs `fn` in a transaction. Side effects outside Postgres belong after this resolves.
 *
 * After a deadlock, a serialization conflict or a lost connection, the whole transaction runs again,
 * so `fn` may run more than once. One case is never repeated: the connection breaking during COMMIT,
 * because the change may already be saved.
 */
export function withTransaction<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  return retry(() => runTransaction(fn), {
    attempts: 4,
    baseMs: 50,
    maxMs: 500,
    isTransient: (err) => neverRan(err) || (err instanceof Error && rolledBack.has(err)),
    onRetry: (err, attempt) => logger.warn({ err, attempt }, 'transaction failed, trying again'),
  });
}

async function runTransaction<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  let committing = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    committing = true;
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (err instanceof Error && (isConflict(err) || (isConnectionLost(err) && !committing))) rolledBack.add(err);
    await client.query('ROLLBACK').catch((e: Error) => {
      broken = e;
    });
    throw err;
  } finally {
    // A connection that could not roll back is discarded instead of reused.
    client.release(broken);
  }
}
