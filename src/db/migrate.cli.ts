import { env } from '../config/env.js';
import { runMigrations } from './migrate.js';

const applied = await runMigrations(env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL);
console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
