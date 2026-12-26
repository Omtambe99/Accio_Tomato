import { withTransaction } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import type { Coords } from '../../utils/geo.js';
import type { OrderRow } from '../orders/orders.service.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_HEARTBEAT_KEY = 'riders:heartbeat';
export const riderMetaKey = (id: string) => `rider:meta:${id}`;
const riderOnlineKey = (id: string) => `rider:online:${id}`;
const activeOrdersKey = (id: string) => `rider:active_orders:${id}`;
const orderCacheKey = (id: string) => `order:cache:${id}`;

/** A rider who has been silent this long is offline. */
export const OFFLINE_AFTER_MS = 60_000;
const ORDER_CACHE_SECONDS = 24 * 3600;

/** The part of an order that a location ping needs. Cached in Redis so pings skip Postgres. */
export type TrackedOrder = Pick<
  OrderRow,
  'id' | 'status' | 'rider_id' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng'
>;
export type RiderPosition = Coords & { updated_at: number };

type Batch = ReturnType<typeof redis.pipeline>;

async function execute(batch: Batch): Promise<unknown[]> {
  const results = (await batch.exec()) ?? [];
  const failed = results.find(([err]) => err)?.[0];
  if (failed) throw failed;
  return results.map(([, value]) => value);
}

/** Redis GEO stops at latitude 85.05, so the index stores the nearest latitude it can. */
export const geoIndexLat = (lat: number) => Math.min(85.05, Math.max(-85.05, lat));

function queuePosition(batch: Batch, id: string, { lat, lng }: Coords, now: number): void {
  batch.geoadd(RIDERS_GEO_KEY, lng, geoIndexLat(lat), id);
  batch.hset(riderMetaKey(id), { lat, lng, updated_at: now });
  batch.set(riderOnlineKey(id), 1, 'PX', OFFLINE_AFTER_MS);
  batch.zadd(RIDERS_HEARTBEAT_KEY, now, id);
}

/** Stores a position and returns the rider's active orders. At most two round trips, no Postgres. */
export async function savePosition(id: string, position: Coords, now: number): Promise<TrackedOrder[]> {
  const batch = redis.pipeline();
  queuePosition(batch, id, position, now);
  batch.smembers(activeOrdersKey(id));
  const orderIds = (await execute(batch)).at(-1) as string[];
  if (orderIds.length === 0) return [];
  const cached = await redis.mget(orderIds.map(orderCacheKey));
  return cached.filter((json) => json !== null).map((json) => JSON.parse(json) as TrackedOrder);
}

export type RiderSeed = Coords & { id: string; capacity: number };

/** Puts new riders online with an empty load, in one round trip. */
export async function seedOnlineRiders(riders: RiderSeed[]): Promise<void> {
  if (riders.length === 0) return;
  const now = Date.now();
  const batch = redis.pipeline();
  for (const r of riders) {
    queuePosition(batch, r.id, r, now);
    batch.hset(riderMetaKey(r.id), { capacity: r.capacity, active_load: 0 });
  }
  await execute(batch);
}

/** The last known position. It outlives the rider going offline; `updated_at` tells how old it is. */
export async function getRiderPosition(id: string): Promise<RiderPosition | null> {
  const [lat, lng, at] = await redis.hmget(riderMetaKey(id), 'lat', 'lng', 'updated_at');
  return lat && lng ? { lat: Number(lat), lng: Number(lng), updated_at: Number(at) } : null;
}

/** Which of these riders sent a ping within the last 60 seconds. */
export async function filterOnline(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const scores = await redis.zmscore(RIDERS_HEARTBEAT_KEY, ...ids);
  const oldest = Date.now() - OFFLINE_AFTER_MS;
  return new Set(ids.filter((_, i) => Number(scores[i] ?? 0) >= oldest));
}

// Atomic, so a rider who pings during the sweep is not removed.
const SWEEP = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1], 'LIMIT', 0, 1000)
if #stale > 0 then
  redis.call('ZREM', KEYS[1], unpack(stale))
  redis.call('ZREM', KEYS[2], unpack(stale))
end
return stale`;

/** Takes silent riders off the map and returns their ids. */
export async function sweepOfflineRiders(now = Date.now()): Promise<string[]> {
  return (await redis.eval(SWEEP, 2, RIDERS_HEARTBEAT_KEY, RIDERS_GEO_KEY, now - OFFLINE_AFTER_MS)) as string[];
}

/**
 * Copies a rider's load and open orders from Postgres to Redis. Call it after the change commits.
 *
 * The row lock is held during the Redis write, so parallel syncs run one at a time and the last
 * one writes the latest state. Failing here is safe: Postgres enforces capacity, not this copy.
 */
export async function syncRiderState(id: string): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows: riders } = await tx.query<{ capacity: number; active_load: number }>(
      'SELECT capacity, active_load FROM users WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!riders[0]) return;
    const { rows: orders } = await tx.query<TrackedOrder>(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [id],
    );
    const batch = redis.multi();
    batch.hset(riderMetaKey(id), riders[0]);
    batch.del(activeOrdersKey(id));
    if (orders.length > 0) batch.sadd(activeOrdersKey(id), ...orders.map((o) => o.id));
    for (const o of orders) batch.set(orderCacheKey(o.id), JSON.stringify(o), 'EX', ORDER_CACHE_SECONDS);
    await execute(batch);
  });
}
