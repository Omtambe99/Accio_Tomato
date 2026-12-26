import { pool } from '../../config/db.js';
import type { OrderRow } from '../orders/orders.service.js';
import type { OrderStatus } from '../orders/orders.state.js';
import { filterOnline } from '../riders/riders.store.js';
import { remainingTrip } from '../tracking/eta.js';
import { isFinal, riderPositionFor } from '../tracking/tracking.events.js';
import { classifyDelay } from './delay.js';

/** What each status means for the customer. The model gets this too, so it does not have to guess. */
export const STATUS_MEANING: Record<OrderStatus, string> = {
  PLACED: 'Your order has been placed, but the restaurant has not accepted it yet',
  ACCEPTED: 'The restaurant has accepted your order and is preparing it',
  READY: 'Your food is ready at the restaurant',
  PICKED_UP: 'Your food has been picked up and is on its way',
  DELIVERED: 'Your order has been delivered',
  CANCELLED: 'Your order was cancelled',
};

export const TOOL_DESCRIPTIONS = {
  get_order_snapshot: 'Exact current status, payment status, timestamps and status history of the order.',
  get_rider_tracking: 'Assigned rider, their last location and whether they are online, distance left and ETA.',
  get_dispatch_telemetry: 'How the search for a rider went: offers made, expired and declined, and surge.',
  classify_delay_reason: 'Whether the order is delayed, and the reason. Use it for any question about lateness.',
} as const;
export type ToolName = keyof typeof TOOL_DESCRIPTIONS;

/**
 * The support tools, bound to one order that the caller may see. Each reads real data, at most
 * once per question, so everything in one answer agrees. Since the order is fixed here, nothing
 * written in a question can make a tool read someone else's order.
 */
export function createToolbox(orderId: string) {
  const memo = <T>(load: () => Promise<T>) => {
    let result: Promise<T> | undefined;
    return () => (result ??= load());
  };

  const order = memo(async () => {
    const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
    return rows[0]!;
  });

  const snapshot = memo(async () => {
    const o = await order();
    return {
      order_id: o.id,
      status: o.status,
      status_meaning: STATUS_MEANING[o.status],
      payment_status: o.payment_status,
      rider_id: o.rider_id,
      created_at: o.created_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
      status_history: o.status_history.map(({ from, to, at }) => ({ from, to, at })),
    };
  });

  const tracking = memo(async () => {
    const o = await order();
    const position = await riderPositionFor(o);
    const tracked = o.rider_id !== null && !isFinal(o.status);
    return {
      rider_assigned: o.rider_id !== null,
      rider_online: tracked ? (await filterOnline([o.rider_id!])).has(o.rider_id!) : null,
      rider_location: position && { lat: position.lat, lng: position.lng },
      seconds_since_last_ping: position && Math.round((Date.now() - position.updated_at) / 1000),
      ...remainingTrip(o, position),
    };
  });

  const telemetry = memo(async () => {
    const { rows } = await pool.query<{ offers: number; expired: number; declined: number }>(
      `SELECT count(*)::int AS offers,
              count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
              count(*) FILTER (WHERE status = 'DECLINED')::int AS declined
       FROM dispatch_offers WHERE order_id = $1`,
      [orderId],
    );
    const { offers, expired, declined } = rows[0]!;
    return {
      offers_made: offers,
      offers_expired: expired,
      offers_declined: declined,
      surge_multiplier: (await order()).surge_multiplier,
    };
  });

  const delay = memo(async () => {
    const o = await order();
    const [rider, offers] = await Promise.all([tracking(), telemetry()]);
    const trip = remainingTrip({ ...o, status: 'PICKED_UP' }, null);
    return classifyDelay(
      {
        order: o,
        missedOffers: offers.offers_expired + offers.offers_declined,
        riderOnline: rider.rider_online,
        tripMinutes: (trip.eta_seconds ?? 0) / 60,
      },
      new Date(),
    );
  });

  return {
    get_order_snapshot: snapshot,
    get_rider_tracking: tracking,
    get_dispatch_telemetry: telemetry,
    classify_delay_reason: delay,
  } satisfies Record<ToolName, () => Promise<object>>;
}

export type Toolbox = ReturnType<typeof createToolbox>;
