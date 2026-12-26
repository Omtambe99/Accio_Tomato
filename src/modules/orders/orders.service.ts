import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterCommit } from '../../common/background.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { retry } from '../../common/retry.js';
import { pool, withTransaction } from '../../config/db.js';
import { isConnectionLost, neverRan } from '../../db/errors.js';
import type { Coords } from '../../utils/geo.js';
import type { Role } from '../auth/auth.schema.js';
import type { AuthUser } from '../auth/token.js';
import { cancelOfferTimeout, enqueueDispatch } from '../dispatch/dispatch.queue.js';
import { removeWaitingOrder } from '../dispatch/surge.js';
import { syncRiderState } from '../riders/riders.store.js';
import { remainingTrip } from '../tracking/eta.js';
import { publishTrackEvent, riderPositionFor } from '../tracking/tracking.events.js';
import type { CreateOrderInput, OrderItem } from './orders.schema.js';
import { allowedNext, type OrderStatus, rolesForTransition } from './orders.state.js';

export type StatusHistoryEntry = {
  from: OrderStatus | null;
  to: OrderStatus;
  at: string;
  by: string;
  by_role: Role | 'system';
};

export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED';
  total: number;
  items: OrderItem[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  delivery_address: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  surge_multiplier: number;
  batch_group_id: string | null;
  created_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  updated_at: Date;
  status_history: StatusHistoryEntry[];
};

export type Order = Omit<OrderRow, 'idempotency_key' | 'request_hash'> & { eta_seconds: number | null };

/** Pickup point for a restaurant that never set its position: central Bengaluru. */
const DEFAULT_PICKUP: Coords = { lat: 12.9716, lng: 77.5946 };
/** Roughly 1.5 km from the pickup point, for orders sent without a drop-off. */
const DEFAULT_DROPOFF_OFFSET = 0.01;

const TIMESTAMP_COLUMN: Record<Exclude<OrderStatus, 'PLACED'>, string> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export async function present(row: OrderRow): Promise<Order> {
  const { idempotency_key: _key, request_hash: _hash, ...order } = row;
  return { ...order, eta_seconds: remainingTrip(row, await riderPositionFor(row)).eta_seconds };
}

function takesPart(order: OrderRow, user: AuthUser): boolean {
  return user.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
}

/** The same for two requests that ask for the same order, whatever the order of their JSON keys. */
export function fingerprint(input: CreateOrderInput): string {
  const sorted = (_key: string, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value;
  return createHash('sha256').update(JSON.stringify(input, sorted)).digest('hex');
}

type Created = { order: Order; created: boolean };

/**
 * Places an order. With an idempotency key, sending the same request again returns the first order.
 *
 * A lost connection leaves open whether the order was saved. With a key it is safe to try again,
 * because a second insert does nothing. Without one, the caller gets the error and must decide.
 */
export function createOrder(input: CreateOrderInput, user: AuthUser, idempotencyKey?: string): Promise<Created> {
  return retry(() => insertOrder(input, user, idempotencyKey), {
    attempts: 4,
    baseMs: 50,
    maxMs: 500,
    isTransient: (err) => neverRan(err) || (idempotencyKey !== undefined && isConnectionLost(err)),
    onRetry: (err, attempt) => logger.warn({ err, attempt }, 'placing the order failed, trying again'),
  });
}

async function insertOrder(input: CreateOrderInput, user: AuthUser, idempotencyKey?: string): Promise<Created> {
  const { rows: restaurants } = await pool.query<{ lat: number | null; lng: number | null }>(
    `SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`,
    [input.restaurantId],
  );
  const restaurant = restaurants[0];
  if (!restaurant) throw new NotFoundError('That restaurant does not exist', 'RESTAURANT_NOT_FOUND');

  let customerId = user.id;
  if (user.role === 'admin' && input.customerId) {
    const { rowCount } = await pool.query(`SELECT 1 FROM users WHERE id = $1 AND role = 'customer'`, [
      input.customerId,
    ]);
    if (!rowCount) throw new NotFoundError('That customer does not exist', 'CUSTOMER_NOT_FOUND');
    customerId = input.customerId;
  }

  const pickup =
    restaurant.lat !== null && restaurant.lng !== null ? { lat: restaurant.lat, lng: restaurant.lng } : DEFAULT_PICKUP;
  const dropoff = input.dropoff ?? {
    lat: Math.min(90, pickup.lat + DEFAULT_DROPOFF_OFFSET),
    lng: Math.min(180, pickup.lng + DEFAULT_DROPOFF_OFFSET),
  };
  const key = idempotencyKey === undefined ? null : `${user.id}:${idempotencyKey}`;
  const hash = key && fingerprint(input);

  // A parallel insert with the same key waits here for the first one to commit, then does nothing.
  const { rows } = await pool.query<OrderRow>(
    `INSERT INTO orders (customer_id, restaurant_id, total, items, pickup_lat, pickup_lng,
                         dropoff_lat, dropoff_lng, delivery_address, idempotency_key, request_hash, status_history)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $13,
             jsonb_build_array(jsonb_build_object(
               'from', NULL, 'to', 'PLACED', 'at', now(), 'by', $11::text, 'by_role', $12::text)))
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [
      customerId,
      input.restaurantId,
      input.total,
      JSON.stringify(input.items),
      pickup.lat,
      pickup.lng,
      dropoff.lat,
      dropoff.lng,
      input.deliveryAddress,
      key,
      user.id,
      user.role,
      hash,
    ],
  );
  if (rows[0]) return { order: await present(rows[0]), created: true };

  const { rows: existing } = await pool.query<OrderRow>('SELECT * FROM orders WHERE idempotency_key = $1', [key]);
  if (!existing[0]) throw new Error('An idempotency conflict was reported, but no order has that key');
  if (existing[0].request_hash && existing[0].request_hash !== hash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
  }
  return { order: await present(existing[0]), created: false };
}

/** Reads an order, or throws if it does not exist or `user` has no part in it. */
export async function loadOrderFor(id: string, user: AuthUser): Promise<OrderRow> {
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  if (!rows[0]) throw new NotFoundError('That order does not exist', 'ORDER_NOT_FOUND');
  if (!takesPart(rows[0], user)) throw new ForbiddenError('This order is not yours');
  return rows[0];
}

export async function getOrder(id: string, user: AuthUser): Promise<Order> {
  return present(await loadOrderFor(id, user));
}

/** Throws unless `user` may move `order` to `to` right now. */
function assertTransition(order: OrderRow, to: OrderStatus, user: AuthUser): void {
  if (!takesPart(order, user)) throw new ForbiddenError('This order is not yours');

  const from = order.status;
  const roles = rolesForTransition(from, to);
  if (!roles) {
    const tooLateToCancel = to === 'CANCELLED' && (from === 'PICKED_UP' || from === 'DELIVERED');
    throw new ConflictError(
      tooLateToCancel ? 'INVALID_TRANSITION' : 'INVALID_STATE_TRANSITION',
      tooLateToCancel
        ? `An order that is ${from} cannot be cancelled`
        : `An order cannot go from ${from} to ${to}`,
      [{ from, to, allowed: allowedNext(from) }],
    );
  }
  if (!roles.includes(user.role)) {
    throw new ForbiddenError(`Moving an order to ${to} needs one of these roles: ${roles.join(', ')}`);
  }
  if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
    throw new ConflictError('PAYMENT_REQUIRED', 'The order must be paid before it is accepted', [
      { payment_status: order.payment_status },
    ]);
  }
  if (to === 'PICKED_UP' && !order.rider_id) {
    throw new ConflictError('RIDER_NOT_ASSIGNED', 'The order has no rider yet');
  }
}

async function releaseRider(tx: pg.PoolClient, riderId: string, orderId: string): Promise<void> {
  const { rowCount } = await tx.query(
    'UPDATE users SET active_load = active_load - 1 WHERE id = $1 AND active_load > 0',
    [riderId],
  );
  // The load is already wrong at this point. Refusing the delivery would not repair it.
  if (!rowCount) logger.error({ riderId, orderId }, 'rider load was already 0 when an order was released');
}

export async function changeStatus(id: string, to: OrderStatus, user: AuthUser): Promise<Order> {
  const { order, changed, cancelledOffers } = await withTransaction(async (tx) => {
    const { rows } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    const current = rows[0];
    if (!current) throw new NotFoundError('That order does not exist', 'ORDER_NOT_FOUND');
    assertTransition(current, to, user);
    // Nothing moves to PLACED; the check only narrows the type for TIMESTAMP_COLUMN.
    if (to === current.status || to === 'PLACED') {
      return { order: current, changed: false, cancelledOffers: [] };
    }

    // Lock order: orders, dispatch_offers, users. See PLAN.md.
    let cancelledOffers: string[] = [];
    if (to === 'CANCELLED') {
      const { rows: offers } = await tx.query<{ id: string }>(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = COALESCE(responded_at, clock_timestamp())
         WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')
         RETURNING id`,
        [id],
      );
      cancelledOffers = offers.map((o) => o.id);
    }
    if ((to === 'CANCELLED' || to === 'DELIVERED') && current.rider_id) {
      await releaseRider(tx, current.rider_id, id);
    }

    // clock_timestamp(), because now() is when the transaction began, before it waited for the lock.
    const { rows: updated } = await tx.query<OrderRow>(
      `UPDATE orders
       SET status = $2, ${TIMESTAMP_COLUMN[to]} = clock_timestamp(), updated_at = clock_timestamp(),
           status_history = status_history || jsonb_build_object(
             'from', status, 'to', $2::text, 'at', clock_timestamp(), 'by', $3::text, 'by_role', $4::text)
       WHERE id = $1
       RETURNING *`,
      [id, to, user.id, user.role],
    );
    return { order: updated[0]!, changed: true, cancelledOffers };
  });

  if (changed) {
    await afterCommit(
      publishTrackEvent('status', order),
      ...(order.rider_id ? [syncRiderState(order.rider_id)] : []),
      ...(to === 'READY' ? [enqueueDispatch(id)] : []),
      ...(to === 'CANCELLED' ? [removeWaitingOrder(id), ...cancelledOffers.map(cancelOfferTimeout)] : []),
    );
  }
  return present(order);
}
