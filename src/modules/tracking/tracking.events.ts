import { logger } from '../../common/logger.js';
import { redisPub } from '../../config/redis.js';
import type { Coords } from '../../utils/geo.js';
import type { OrderStatus } from '../orders/orders.state.js';
import { getRiderPosition, type RiderPosition, type TrackedOrder } from '../riders/riders.store.js';
import { type Remaining, remainingTrip } from './eta.js';

export type TrackEventType = 'snapshot' | 'status' | 'rider_assigned' | 'location';

export type TrackEvent = Remaining & {
  type: TrackEventType;
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  rider_location: Coords | null;
  updated_at: string;
};

export const trackChannel = (orderId: string) => `order:track:${orderId}`;
export const isFinal = (status: OrderStatus) => status === 'DELIVERED' || status === 'CANCELLED';

/** The assigned rider's position while the order is open. Null if unknown or Redis is down. */
export async function riderPositionFor(order: TrackedOrder): Promise<RiderPosition | null> {
  if (!order.rider_id || isFinal(order.status)) return null;
  return getRiderPosition(order.rider_id).catch((err: unknown) => {
    logger.warn({ err, orderId: order.id }, 'rider position unavailable');
    return null;
  });
}

export function buildTrackEvent(type: TrackEventType, order: TrackedOrder, rider: Coords | null): TrackEvent {
  return {
    type,
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id,
    rider_location: rider && { lat: rider.lat, lng: rider.lng },
    ...remainingTrip(order, rider),
    updated_at: new Date().toISOString(),
  };
}

export async function publishTrackEvent(
  type: TrackEventType,
  order: TrackedOrder,
  rider?: RiderPosition,
): Promise<void> {
  const event = buildTrackEvent(type, order, rider ?? (await riderPositionFor(order)));
  await redisPub.publish(trackChannel(order.id), JSON.stringify(event));
}
