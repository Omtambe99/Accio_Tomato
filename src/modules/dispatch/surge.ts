import { pool } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import type { Coords } from '../../utils/geo.js';
import { geoIndexLat } from '../riders/riders.store.js';
import { findNearbyRiders } from './candidates.js';
import { WAITING_ORDERS_KEY } from './waiting.js';

export const ZONE_RADIUS_KM = 3;
const MAX_MULTIPLIER = 2;

export async function addWaitingOrder(id: string, pickup: Coords): Promise<void> {
  await redis.geoadd(WAITING_ORDERS_KEY, pickup.lng, geoIndexLat(pickup.lat), id);
}

export async function removeWaitingOrder(id: string): Promise<void> {
  await redis.zrem(WAITING_ORDERS_KEY, id);
}

async function countWaitingOrders(center: Coords): Promise<number> {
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

const CACHE_MS = 2_000;
const cache = new Map<string, { score: Promise<number>; expiresAt: number }>();

async function measure(center: Coords): Promise<number> {
  const [waiting, riders] = await Promise.all([countWaitingOrders(center), findNearbyRiders(center, ZONE_RADIUS_KM)]);
  const { rows } = await pool.query<{ free: number }>(
    'SELECT count(*)::int AS free FROM users WHERE id = ANY($1) AND active_load = 0',
    [riders.map((r) => r.id)],
  );
  return surgeScore(waiting, rows[0]!.free);
}

/** The surge score around a point. Orders within about 1 km of each other share it for 2 seconds. */
export function currentSurge(center: Coords): Promise<number> {
  const now = Date.now();
  // A Map keeps insertion order and every entry lives equally long, so expired ones are at the front.
  for (const [key, entry] of cache) {
    if (entry.expiresAt > now) break;
    cache.delete(key);
  }
  const key = `${center.lat.toFixed(2)}:${center.lng.toFixed(2)}`;
  let entry = cache.get(key);
  if (!entry) {
    entry = { score: measure(center), expiresAt: now + CACHE_MS };
    cache.set(key, entry);
    entry.score.catch(() => cache.delete(key));
  }
  return entry.score;
}
