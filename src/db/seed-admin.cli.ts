import { z } from 'zod';
import { pool } from '../config/db.js';
import { closeRedis } from '../config/redis.js';
import { emailSchema, passwordSchema } from '../modules/auth/auth.schema.js';
import { hashPassword } from '../modules/auth/auth.service.js';

const input = z
  .object({ ADMIN_EMAIL: emailSchema, ADMIN_PASSWORD: passwordSchema })
  .safeParse(process.env);

if (!input.success) {
  console.error(`Set ADMIN_EMAIL and ADMIN_PASSWORD in .env first.\n${z.prettifyError(input.error)}`);
  process.exitCode = 1;
} else {
  const { rowCount } = await pool.query(
    `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, 'Admin', 'admin')
     ON CONFLICT (email) DO NOTHING`,
    [input.data.ADMIN_EMAIL, await hashPassword(input.data.ADMIN_PASSWORD)],
  );
  console.log(rowCount ? 'Admin created' : 'That email is already registered; nothing changed');
}
await pool.end();
await closeRedis();
