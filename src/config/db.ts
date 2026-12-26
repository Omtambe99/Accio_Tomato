import pg from 'pg';
import { logger } from '../common/logger.js';
import { env } from './env.js';

// NUMERIC arrives as a string by default. Ours are money up to 10^10 with two decimals,
// which a double represents exactly enough to round-trip.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  connectionTimeoutMillis: 10_000,
  options: '-c timezone=UTC',
});

// Without a listener, an idle connection dropping would crash the process.
pool.on('error', (err) => logger.error({ err }, 'idle postgres connection failed'));

export type Db = pg.Pool | pg.PoolClient;

/** Runs `fn` in a transaction. Side effects outside Postgres belong after this resolves. */
export async function withTransaction<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => {
      broken = e;
    });
    throw err;
  } finally {
    // A connection that could not roll back is discarded instead of reused.
    client.release(broken);
  }
}
