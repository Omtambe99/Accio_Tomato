import bcrypt from 'bcryptjs';
import type { z } from 'zod';
import { afterCommit } from '../../common/background.js';
import { ConflictError, ForbiddenError, UnauthorizedError } from '../../common/errors.js';
import { pool } from '../../config/db.js';
import { syncRiderState } from '../riders/riders.store.js';
import type { loginSchema, registerSchema, Role } from './auth.schema.js';
import type { AuthUser } from './token.js';

export type PublicUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  capacity: number;
  active_load: number;
  lat: number | null;
  lng: number | null;
  created_at: Date;
};

const PUBLIC_COLUMNS = 'id, email, name, role, capacity, active_load, lat, lng, created_at';
const BCRYPT_ROUNDS = 10;

export const hashPassword = (password: string) => bcrypt.hash(password, BCRYPT_ROUNDS);

// Compared against when the email is unknown, so response time does not reveal which emails exist.
const dummyHash = hashPassword('no-such-user');

export async function register(input: z.output<typeof registerSchema>, caller?: AuthUser): Promise<PublicUser> {
  if (input.role === 'admin' && caller?.role !== 'admin') {
    throw new ForbiddenError('Only an admin can create another admin');
  }
  const { rows } = await pool.query<PublicUser>(
    `INSERT INTO users (email, password_hash, name, role, capacity, lat, lng)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (email) DO NOTHING
     RETURNING ${PUBLIC_COLUMNS}`,
    [
      input.email,
      await hashPassword(input.password),
      input.name,
      input.role,
      input.role === 'rider' ? (input.capacity ?? 1) : 1,
      input.lat ?? null,
      input.lng ?? null,
    ],
  );
  const user = rows[0];
  if (!user) throw new ConflictError('EMAIL_TAKEN', 'That email is already registered');
  if (user.role === 'rider') await afterCommit(syncRiderState(user.id));
  return user;
}

export async function login({ email, password }: z.output<typeof loginSchema>): Promise<PublicUser> {
  const { rows } = await pool.query<PublicUser & { password_hash: string }>(
    `SELECT ${PUBLIC_COLUMNS}, password_hash FROM users WHERE email = $1`,
    [email],
  );
  const matches = await bcrypt.compare(password, rows[0]?.password_hash ?? (await dummyHash));
  if (!rows[0] || !matches) throw new UnauthorizedError('Wrong email or password', 'INVALID_CREDENTIALS');
  const { password_hash: _, ...user } = rows[0];
  return user;
}

export async function getUser(id: string): Promise<PublicUser> {
  const { rows } = await pool.query<PublicUser>(`SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1`, [id]);
  if (!rows[0]) throw new UnauthorizedError('This account no longer exists', 'INVALID_TOKEN');
  return rows[0];
}
