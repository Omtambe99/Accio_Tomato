import type { TestProject } from 'vitest/node';

export default async function setup(project: TestProject): Promise<void> {
  // Vitest applies test.env to workers only, and the app reads it on import.
  Object.assign(process.env, project.config.env);
  const { runMigrations } = await import('../src/db/migrate.js');
  await runMigrations(process.env.DATABASE_URL!);

  // Start clean, so orders and riders from an earlier run cannot take part in this one.
  const { pool } = await import('../src/config/db.js');
  const { redis, closeRedis } = await import('../src/config/redis.js');
  const { rows } = await pool.query<{ name: string }>('SELECT current_database() AS name');
  if (!rows[0]!.name.includes('test')) throw new Error(`Refusing to clear "${rows[0]!.name}": not a test database`);
  await pool.query('TRUNCATE users, orders, dispatch_offers, processed_webhooks');
  await redis.flushdb();
  await pool.end();
  await closeRedis();
}
