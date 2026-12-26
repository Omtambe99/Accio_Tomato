import { Router } from 'express';
import { ValidationError } from '../../common/errors.js';
import { idParams, validated } from '../../common/validate.js';
import { env } from '../../config/env.js';
import { rateLimiter } from '../../middlewares/rateLimiter.js';
import { currentUser, requireAuth } from '../auth/auth.middleware.js';
import { createOrderSchema, idempotencyKeySchema, updateStatusSchema } from './orders.schema.js';
import { changeStatus, createOrder, getOrder } from './orders.service.js';

export function ordersRouter(): Router {
  const router = Router();

  router.post(
    '/',
    requireAuth('customer', 'admin'),
    rateLimiter({
      scope: 'orders',
      limit: env.RATE_LIMIT_ORDERS_PER_MINUTE,
      caller: (req) => currentUser(req).id,
    }),
    validated({ body: createOrderSchema }, async (req, res, { body }) => {
      const key = idempotencyKeySchema.safeParse(req.get('idempotency-key'));
      if (!key.success) {
        throw new ValidationError([
          { in: 'headers', path: 'Idempotency-Key', message: 'Must be between 1 and 200 characters' },
        ]);
      }
      const { order, created } = await createOrder(body, currentUser(req), key.data);
      res.status(created ? 201 : 200).json(order);
    }),
  );

  router.get(
    '/:id',
    requireAuth(),
    validated({ params: idParams }, async (req, res, { params }) => {
      res.json(await getOrder(params.id, currentUser(req)));
    }),
  );

  router.post(
    '/:id/status',
    requireAuth(),
    validated({ params: idParams, body: updateStatusSchema }, async (req, res, { params, body }) => {
      res.json(await changeStatus(params.id, body.status, currentUser(req)));
    }),
  );

  return router;
}
