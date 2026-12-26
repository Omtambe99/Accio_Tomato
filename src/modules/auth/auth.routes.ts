import { type Response, Router } from 'express';
import { validated } from '../../common/validate.js';
import { env } from '../../config/env.js';
import { shedWhenBusy } from '../../middlewares/loadShedding.js';
import { rateLimiter } from '../../middlewares/rateLimiter.js';
import { callerIfAny, currentUser, requireAuth } from './auth.middleware.js';
import { loginSchema, registerSchema } from './auth.schema.js';
import { getUser, login, type PublicUser, register } from './auth.service.js';
import { signToken } from './token.js';

function sendSession(res: Response, status: number, user: PublicUser): void {
  const token = signToken(user);
  res.cookie('token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    maxAge: env.JWT_EXPIRES_IN_SECONDS * 1000,
  });
  res.status(status).json({ token, user });
}

export function authRouter(): Router {
  const router = Router();
  const limit = rateLimiter({ scope: 'auth', perMinute: env.RATE_LIMIT_AUTH_PER_MIN });

  router.post(
    '/register',
    limit,
    shedWhenBusy,
    validated({ body: registerSchema }, async (req, res, { body }) => {
      sendSession(res, 201, await register(body, callerIfAny(req)));
    }),
  );

  router.post(
    '/login',
    limit,
    shedWhenBusy,
    validated({ body: loginSchema }, async (_req, res, { body }) => {
      sendSession(res, 200, await login(body));
    }),
  );

  router.get('/me', requireAuth(), async (req, res) => {
    res.json({ user: await getUser(currentUser(req).id) });
  });

  return router;
}
