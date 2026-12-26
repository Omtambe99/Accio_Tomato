import { type Coords, computeEtaSeconds, haversineMeters } from '../../utils/geo.js';
import type { TrackedOrder } from '../riders/riders.store.js';

const RIDER_SPEED_KMH = 25;
/** Streets are longer than straight lines. */
const ROAD_FACTOR = 1.3;
/** Time still needed besides travelling: cooking, then handing the food over. */
const WAIT_SECONDS = { PLACED: 600, ACCEPTED: 600, READY: 120, PICKED_UP: 0 };

export type Remaining = { distance_meters: number | null; eta_seconds: number | null };

/** What is left until delivery, by road: zero once delivered, null once cancelled. */
export function remainingTrip(order: Omit<TrackedOrder, 'id' | 'rider_id'>, rider: Coords | null): Remaining {
  if (order.status === 'CANCELLED') return { distance_meters: null, eta_seconds: null };
  if (order.status === 'DELIVERED') return { distance_meters: 0, eta_seconds: 0 };
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff = { lat: order.dropoff_lat, lng: order.dropoff_lng };
  const straight =
    order.status === 'PICKED_UP'
      ? haversineMeters(rider ?? pickup, dropoff)
      : (rider ? haversineMeters(rider, pickup) : 0) + haversineMeters(pickup, dropoff);
  const meters = straight * ROAD_FACTOR;
  return {
    distance_meters: Math.round(meters),
    eta_seconds: computeEtaSeconds(meters, RIDER_SPEED_KMH) + WAIT_SECONDS[order.status],
  };
}
