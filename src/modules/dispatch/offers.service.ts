import type pg from 'pg';
import { afterCommit } from '../../common/background.js';
import { ConflictError, NotFoundError } from '../../common/errors.js';
import { pool, withTransaction } from '../../config/db.js';
import { type Order, type OrderRow, present } from '../orders/orders.service.js';
import { syncRiderState } from '../riders/riders.store.js';
import { publishTrackEvent } from '../tracking/tracking.events.js';
import { cancelOfferTimeout, enqueueDispatch } from './dispatch.queue.js';
import { removeWaitingOrder } from './surge.js';

type OfferRow = {
  order_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';
  attempt_number: number;
  expired: boolean;
};

export async function listOpenOffers(riderId: string) {
  const { rows } = await pool.query<{ offer_id: string; order_id: string; expires_at: Date }>(
    `SELECT id AS offer_id, order_id, expires_at FROM dispatch_offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
     ORDER BY created_at`,
    [riderId],
  );
  return rows;
}

function assertOpen(offer: OfferRow): void {
  if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expired)) {
    throw new ConflictError('OFFER_EXPIRED', 'This offer has expired');
  }
  if (offer.status !== 'PENDING') {
    throw new ConflictError('OFFER_NOT_AVAILABLE', `This offer is already ${offer.status}`);
  }
}

async function lockOffer(tx: pg.PoolClient, offerId: string): Promise<OfferRow> {
  await tx.query('SELECT 1 FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);
  // Read again after the lock is held, so the expiry check does not use a time from before the wait.
  const { rows } = await tx.query<OfferRow>(
    `SELECT order_id, status, attempt_number, expires_at <= clock_timestamp() AS expired
     FROM dispatch_offers WHERE id = $1`,
    [offerId],
  );
  return rows[0]!;
}

async function findOrderId(db: pg.Pool | pg.PoolClient, riderId: string, offerId: string): Promise<string> {
  const { rows } = await db.query<{ order_id: string }>(
    'SELECT order_id FROM dispatch_offers WHERE id = $1 AND rider_id = $2',
    [offerId, riderId],
  );
  if (!rows[0]) throw new NotFoundError('That offer does not exist', 'OFFER_NOT_FOUND');
  return rows[0].order_id;
}

/**
 * Assigns the order to the rider. All checks and writes happen under three row locks, taken in
 * the order every transaction uses (orders, dispatch_offers, users), so racing accepts, timeouts
 * and cancellations queue up behind each other instead of deadlocking.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<Order> {
  const order = await withTransaction(async (tx) => {
    const orderId = await findOrderId(tx, riderId, offerId);
    const { rows: orders } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    assertOpen(await lockOffer(tx, offerId));
    if (orders[0]!.status !== 'READY' || orders[0]!.rider_id) {
      throw new ConflictError('OFFER_NOT_AVAILABLE', 'This order no longer needs a rider');
    }
    const { rows: riders } = await tx.query<{ capacity: number; active_load: number }>(
      'SELECT capacity, active_load FROM users WHERE id = $1 FOR UPDATE',
      [riderId],
    );
    if (riders[0]!.active_load >= riders[0]!.capacity) {
      throw new ConflictError('RIDER_AT_CAPACITY', 'You already carry as many orders as you can');
    }

    // The deadline is checked once more here, because waiting for the rider's lock takes time too.
    const { rowCount } = await tx.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
       WHERE id = $1 AND expires_at > clock_timestamp()`,
      [offerId],
    );
    if (!rowCount) throw new ConflictError('OFFER_EXPIRED', 'This offer has expired');
    // Orders carried together share a batch_group_id.
    const { rows: updated } = await tx.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp(), updated_at = clock_timestamp(),
         batch_group_id = COALESCE(
           (SELECT o.batch_group_id FROM orders o
            WHERE o.rider_id = $2 AND o.status IN ('READY', 'PICKED_UP') AND o.batch_group_id IS NOT NULL
            ORDER BY o.assigned_at DESC LIMIT 1),
           gen_random_uuid())
       WHERE id = $1 RETURNING *`,
      [orderId, riderId],
    );
    await tx.query('UPDATE users SET active_load = active_load + 1 WHERE id = $1', [riderId]);
    return updated[0]!;
  });

  await afterCommit(
    syncRiderState(riderId),
    publishTrackEvent('rider_assigned', order),
    cancelOfferTimeout(offerId),
    removeWaitingOrder(order.id),
  );
  return present(order);
}

/** Refuses an offer, so the next rider gets it without waiting for the timeout. */
export async function declineOffer(riderId: string, offerId: string): Promise<void> {
  await findOrderId(pool, riderId, offerId);
  const offer = await withTransaction(async (tx) => {
    const locked = await lockOffer(tx, offerId);
    assertOpen(locked);
    await tx.query(
      `UPDATE dispatch_offers SET status = 'DECLINED', responded_at = clock_timestamp() WHERE id = $1`,
      [offerId],
    );
    return locked;
  });
  await afterCommit(enqueueDispatch(offer.order_id, offer.attempt_number), cancelOfferTimeout(offerId));
}

/** Closes an unanswered offer and moves on to the next rider. Does nothing if it was answered. */
export async function expireOffer(offerId: string): Promise<void> {
  const { rows } = await pool.query<{ order_id: string; attempt_number: number }>(
    // A single UPDATE locks the row and rechecks the status once it holds the lock.
    `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = clock_timestamp()
     WHERE id = $1 AND status = 'PENDING'
     RETURNING order_id, attempt_number`,
    [offerId],
  );
  if (rows[0]) await enqueueDispatch(rows[0].order_id, rows[0].attempt_number);
}
