import { redis } from '../../config/redis.js';
import type { Coords } from '../../utils/geo.js';
import { geoIndexLat } from '../riders/riders.store.js';

/** Pickup points of READY orders that still need a rider. */
export const WAITING_ORDERS_KEY = 'orders:waiting:geo';
export const ZONE_RADIUS_KM = 3;
const MAX_MULTIPLIER = 2;

export async function addWaitingOrder(id: string, pickup: Coords): Promise<void> {
  await redis.geoadd(WAITING_ORDERS_KEY, pickup.lng, geoIndexLat(pickup.lat), id);
}

export async function removeWaitingOrder(id: string): Promise<void> {
  await redis.zrem(WAITING_ORDERS_KEY, id);
}

export async function countWaitingOrders(center: Coords): Promise<number> {
  const ids = (await redis.call(
    'GEOSEARCH', WAITING_ORDERS_KEY, 'FROMLONLAT', center.lng, geoIndexLat(center.lat),
    'BYRADIUS', ZONE_RADIUS_KM, 'km',
  )) as string[];
  return ids.length;
}

/** Waiting orders per free rider in the zone. Above 1 means there is not a free rider for each. */
export const surgeScore = (waitingOrders: number, freeRiders: number) => waitingOrders / Math.max(1, freeRiders);

/** Recorded on the order for reporting: 1.0 without surge, rising to 2.0. */
export function surgeMultiplier(score: number): number {
  return Math.round(Math.min(MAX_MULTIPLIER, Math.max(1, 1 + (score - 1) / 4)) * 100) / 100;
}
