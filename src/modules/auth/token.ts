import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { UnauthorizedError } from '../../common/errors.js';
import { env } from '../../config/env.js';
import { ROLES, type Role } from './auth.schema.js';

export type AuthUser = { id: string; role: Role };

const claims = z.object({ sub: z.guid(), role: z.enum(ROLES) });

export function signToken(user: AuthUser): string {
  return jwt.sign({ role: user.role }, env.JWT_SECRET, {
    subject: user.id,
    algorithm: 'HS256',
    expiresIn: env.JWT_EXPIRES_IN_SECONDS,
  });
}

export function verifyToken(token: string): AuthUser {
  try {
    const { sub, role } = claims.parse(jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }));
    return { id: sub, role };
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) throw new UnauthorizedError('The token has expired', 'TOKEN_EXPIRED');
    throw new UnauthorizedError('The token is invalid', 'INVALID_TOKEN');
  }
}
