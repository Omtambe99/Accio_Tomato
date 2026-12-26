import { Router } from 'express';
import { ValidationError } from '../../common/errors.js';
import { idParams, validated } from '../../common/validate.js';
import { shedWhenBusy } from '../../middlewares/loadShedding.js';
import { actorLimit } from '../../middlewares/rateLimiter.js';
import { currentUser, requireAuth, tokenFromQuery } from '../auth/auth.middleware.js';
import { trackOrder } from '../tracking/tracking.sse.js';
import { createOrderSchema, idempotencyKeySchema, updateStatusSchema } from './orders.schema.js';
import { changeStatus, createOrder, getOrder } from './orders.service.js';

export function ordersRouter(): Router {
  const router = Router();

  router.post(
    '/',
    requireAuth('customer', 'admin'),
    actorLimit,
    shedWhenBusy,
    validated({ body: createOrderSchema }, async (req, res, { body }) => {
      const key = idempotencyKeySchema.safeParse(req.get('idempotency-key'));
      if (!key.success) {
        throw new ValidationError([
          { in: 'headers', path: 'Idempotency-Key', message: 'Must be 1 to 200 printable ASCII characters' },
        ]);
      }
      const { order, created } = await createOrder(body, currentUser(req), key.data);
      if (!created) res.set('Idempotency-Replayed', 'true');
      res.status(created ? 201 : 200).json(order);
    }),
  );

  router.get('/:id/track', tokenFromQuery, requireAuth(), actorLimit, shedWhenBusy, trackOrder);

  router.get(
    '/:id',
    requireAuth(),
    actorLimit,
    shedWhenBusy,
    validated({ params: idParams }, async (req, res, { params }) => {
      res.json(await getOrder(params.id, currentUser(req)));
    }),
  );

  router.post(
    '/:id/status',
    requireAuth(),
    actorLimit,
    validated({ params: idParams, body: updateStatusSchema }, async (req, res, { params, body }) => {
      res.json(await changeStatus(params.id, body.status, currentUser(req)));
    }),
  );

  return router;
}
