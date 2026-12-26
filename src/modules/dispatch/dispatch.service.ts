import { afterCommit } from '../../common/background.js';
import { pool, withTransaction } from '../../config/db.js';
import { env } from '../../config/env.js';
import type { OrderRow } from '../orders/orders.service.js';
import { type Candidate, findCandidates, rankCandidates } from './candidates.js';
import { scheduleOfferTimeout } from './dispatch.queue.js';
import {
  addWaitingOrder,
  countWaitingOrders,
  removeWaitingOrder,
  surgeMultiplier,
  surgeScore,
  ZONE_RADIUS_KM,
} from './surge.js';

const RADII_KM = [ZONE_RADIUS_KM, 6, 12, 25];

export type DispatchResult = 'offered' | 'no-rider' | 'not-needed';

/** Offers the order to this rider, unless the order or the rider changed since they were read. */
async function tryOffer(
  orderId: string,
  rider: Candidate,
  multiplier: number,
): Promise<'offered' | 'rider-changed' | 'not-needed'> {
  const outcome = await withTransaction(async (tx) => {
    // Lock order: orders, dispatch_offers, users. See PLAN.md.
    const { rows: orders } = await tx.query<Pick<OrderRow, 'status' | 'rider_id'>>(
      'SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );
    if (orders[0]?.status !== 'READY' || orders[0].rider_id) return 'not-needed';
    const { rows: offers } = await tx.query<{ total: number; pending: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'PENDING')::int AS pending
       FROM dispatch_offers WHERE order_id = $1`,
      [orderId],
    );
    if (offers[0]!.pending > 0) return 'not-needed';

    // The rider's row lock makes parallel offers to one rider take turns, so each sees the others.
    await tx.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [rider.id]);
    const { rows: load } = await tx.query<{ commitments: number }>(
      `SELECT active_load + (
         SELECT count(*)::int FROM dispatch_offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()
       ) AS commitments
       FROM users WHERE id = $1`,
      [rider.id],
    );
    if (load[0]?.commitments !== rider.commitments) return 'rider-changed';

    const { rows: created } = await tx.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, expires_at, attempt_number)
       VALUES ($1, $2, clock_timestamp() + $3 * INTERVAL '1 millisecond', $4)
       RETURNING id`,
      [orderId, rider.id, env.OFFER_TIMEOUT_MS, offers[0]!.total + 1],
    );
    await tx.query('UPDATE orders SET surge_multiplier = $2 WHERE id = $1', [orderId, multiplier]);
    return { offerId: created[0]!.id };
  });
  if (typeof outcome === 'string') return outcome;
  await afterCommit(scheduleOfferTimeout({ offerId: outcome.offerId, orderId, riderId: rider.id }));
  return 'offered';
}

/** Finds the best available rider for a READY order and offers it to them. */
export async function dispatchOrder(orderId: string): Promise<DispatchResult> {
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const order = rows[0];
  if (order?.status !== 'READY' || order.rider_id) {
    await removeWaitingOrder(orderId);
    return 'not-needed';
  }
  const trip = {
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
  };
  await addWaitingOrder(orderId, trip.pickup);

  const inZone = await findCandidates(orderId, trip.pickup, ZONE_RADIUS_KM);
  const freeInZone = inZone.filter((c) => c.commitments === 0).length;
  const score = surgeScore(await countWaitingOrders(trip.pickup), freeInZone);
  const multiplier = surgeMultiplier(score);

  // Under surge, start wider: a free rider a little further away beats batching onto a busy one.
  for (const radius of score > 1 ? RADII_KM.slice(1) : RADII_KM) {
    const candidates =
      radius === ZONE_RADIUS_KM ? inZone : await findCandidates(orderId, trip.pickup, radius);
    for (const rider of rankCandidates(candidates, trip)) {
      const result = await tryOffer(orderId, rider, multiplier);
      if (result !== 'rider-changed') return result;
    }
  }
  return 'no-rider';
}
