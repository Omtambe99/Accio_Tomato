import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { logger } from '../common/logger.js';

const MIGRATIONS_DIR = new URL('./migrations/', import.meta.url);
const LOCK_ID = 7_261_001; // arbitrary, but must stay the same across versions

async function connect(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

async function connectOrCreate(connectionString: string): Promise<pg.Client> {
  try {
    return await connect(connectionString);
  } catch (err) {
    if ((err as { code?: string }).code !== '3D000') throw err; // 3D000: database does not exist
    const url = new URL(connectionString);
    const name = decodeURIComponent(url.pathname.slice(1));
    url.pathname = '/postgres';
    const admin = await connect(url.toString());
    try {
      await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
      logger.info({ database: name }, 'database created');
    } finally {
      await admin.end();
    }
    return connect(connectionString);
  }
}

/** Whether every file was applied. Needs no lock, so many instances can start at the same time. */
async function isUpToDate(client: pg.Client, files: string[]): Promise<boolean> {
  try {
    const { rows } = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM schema_migrations WHERE name = ANY($1)',
      [files],
    );
    return rows[0]!.n === files.length;
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') return false; // 42P01: the table does not exist yet
    throw err;
  }
}

/** Applies pending migrations in filename order. Safe to run from several instances at once. */
export async function runMigrations(connectionString: string): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const client = await connectOrCreate(connectionString);
  const applied: string[] = [];
  try {
    if (await isUpToDate(client, files)) return applied;
    await client.query('SET statement_timeout = 0');
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(new URL(file, MIGRATIONS_DIR), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed`, { cause: err });
      }
      applied.push(file);
      logger.info({ migration: file }, 'migration applied');
    }
  } finally {
    await client.end(); // also releases the advisory lock
  }
  return applied;
}
