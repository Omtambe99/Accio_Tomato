import { Router } from 'express';
import { validated } from '../../common/validate.js';
import { shedWhenBusy } from '../../middlewares/loadShedding.js';
import { supportLimit } from '../../middlewares/rateLimiter.js';
import { currentUser, requireAuth } from '../auth/auth.middleware.js';
import { askSchema } from './support.schema.js';
import { askSupport } from './support.service.js';

export function supportRouter(): Router {
  const router = Router();
  router.post(
    '/ask',
    requireAuth('customer', 'admin'),
    supportLimit,
    shedWhenBusy,
    validated({ body: askSchema }, async (req, res, { body }) => {
      res.json(await askSupport(body, currentUser(req)));
    }),
  );
  return router;
}
