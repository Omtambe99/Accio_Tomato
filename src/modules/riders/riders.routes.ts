import { type Request, Router } from 'express';
import { afterCommit } from '../../common/background.js';
import { ForbiddenError, NotFoundError } from '../../common/errors.js';
import { idParams, validated } from '../../common/validate.js';
import { pool } from '../../config/db.js';
import { actorLimit } from '../../middlewares/rateLimiter.js';
import { currentUser, requireAuth } from '../auth/auth.middleware.js';
import { acceptOffer, declineOffer, listOpenOffers } from '../dispatch/offers.service.js';
import { nudgeWorker } from '../dispatch/worker.wake.js';
import { publishTrackEvent } from '../tracking/tracking.events.js';
import { locationSchema, offerParams } from './riders.schema.js';
import { savePosition } from './riders.store.js';

/** Riders act for themselves only. An admin may act for any existing rider. */
async function assertActsFor(req: Request, riderId: string): Promise<void> {
  const user = currentUser(req);
  if (user.role === 'rider') {
    if (user.id !== riderId) throw new ForbiddenError('You can only act as yourself');
    return; // the token proves the rider exists, so pings do not touch Postgres
  }
  const { rowCount } = await pool.query(`SELECT 1 FROM users WHERE id = $1 AND role = 'rider'`, [riderId]);
  if (!rowCount) throw new NotFoundError('That rider does not exist', 'RIDER_NOT_FOUND');
}

export function ridersRouter(): Router {
  const router = Router();
  router.use(requireAuth('rider', 'admin'), actorLimit);

  router.post(
    '/:id/location',
    validated({ params: idParams, body: locationSchema }, async (req, res, { params, body }) => {
      await assertActsFor(req, params.id);
      const now = Date.now();
      const orders = await savePosition(params.id, body, now);
      await afterCommit(
        nudgeWorker(),
        ...orders.map((order) => publishTrackEvent('location', order, { ...body, updated_at: now })),
      );
      res.json({ rider_id: params.id, ...body, updated_at: new Date(now), active_orders: orders.length });
    }),
  );

  router.get(
    '/:id/offers',
    validated({ params: idParams }, async (req, res, { params }) => {
      await assertActsFor(req, params.id);
      await afterCommit(nudgeWorker());
      res.json({ offers: await listOpenOffers(params.id) });
    }),
  );

  router.post(
    '/:id/offers/:offerId/accept',
    validated({ params: offerParams }, async (req, res, { params }) => {
      await assertActsFor(req, params.id);
      const order = await acceptOffer(params.id, params.offerId);
      res.json({ offer_id: params.offerId, order_id: order.id, status: 'ACCEPTED', order });
    }),
  );

  router.post(
    '/:id/offers/:offerId/decline',
    validated({ params: offerParams }, async (req, res, { params }) => {
      await assertActsFor(req, params.id);
      await declineOffer(params.id, params.offerId);
      res.json({ offer_id: params.offerId, status: 'DECLINED' });
    }),
  );

  return router;
}
