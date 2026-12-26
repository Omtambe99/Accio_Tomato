import type { Request, RequestHandler } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../common/errors.js';
import type { Role } from './auth.schema.js';
import { type AuthUser, verifyToken } from './token.js';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/** The header wins over the cookie, so an API client is never affected by a stale cookie. */
function readToken(req: Request): string | undefined {
  const header = req.get('authorization');
  if (header) {
    const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!token) throw new UnauthorizedError('Use "Authorization: Bearer <token>"', 'INVALID_TOKEN');
    return token;
  }
  const cookie: unknown = req.cookies?.token;
  return typeof cookie === 'string' && cookie !== '' ? cookie : undefined;
}

/** Copies `?token=` into the header, for EventSource, which cannot send headers. */
export const tokenFromQuery: RequestHandler = (req, _res, next) => {
  const { token } = req.query;
  if (!req.headers.authorization && typeof token === 'string') req.headers.authorization = `Bearer ${token}`;
  next();
};

/** Requires a valid token and, when roles are given, one of those roles. */
export function requireAuth(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    const token = readToken(req);
    if (!token) throw new UnauthorizedError();
    const user = verifyToken(token);
    if (roles.length > 0 && !roles.includes(user.role)) {
      throw new ForbiddenError(`This needs one of these roles: ${roles.join(', ')}`);
    }
    req.user = user;
    next();
  };
}

/** The caller if they sent a valid token. A stale one is ignored, for routes that work without. */
export function callerIfAny(req: Request): AuthUser | undefined {
  try {
    const token = readToken(req);
    return token ? verifyToken(token) : undefined;
  } catch {
    return undefined;
  }
}

/** The authenticated user, for handlers mounted behind `requireAuth`. */
export function currentUser(req: Request): AuthUser {
  if (!req.user) throw new UnauthorizedError();
  return req.user;
}
