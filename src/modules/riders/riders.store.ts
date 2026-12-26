import { logger } from '../../common/logger.js';
import { withTransaction } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import type { Coords } from '../../utils/geo.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_HEARTBEAT_KEY = 'riders:heartbeat';
export const riderKey = (id: string) => `rider:${id}`;

export type RiderSeed = Coords & { id: string; capacity: number };

/** Puts new riders online: position, heartbeat and an empty load, in one round trip. */
export async function seedOnlineRiders(riders: RiderSeed[]): Promise<void> {
  if (riders.length === 0) return;
  const now = Date.now();
  const batch = redis.multi();
  for (const r of riders) {
    batch.geoadd(RIDERS_GEO_KEY, r.lng, r.lat, r.id);
    batch.zadd(RIDERS_HEARTBEAT_KEY, now, r.id);
    batch.hset(riderKey(r.id), { capacity: r.capacity, active_load: 0 });
  }
  const results = await batch.exec();
  const failed = results?.find(([err]) => err)?.[0];
  if (failed) throw failed;
}

export async function getRiderLocation(id: string): Promise<Coords | null> {
  const [position] = await redis.geopos(RIDERS_GEO_KEY, id);
  return position ? { lng: Number(position[0]), lat: Number(position[1]) } : null;
}

/**
 * Copies a rider's capacity and load from Postgres to Redis. Call it after the change commits.
 *
 * The row lock is held during the Redis write, so parallel syncs run one at a time and the last
 * one writes the latest value. Failing here is safe: Postgres enforces capacity, not this copy.
 */
export async function syncRiderState(id: string): Promise<void> {
  try {
    await withTransaction(async (tx) => {
      const { rows } = await tx.query<{ capacity: number; active_load: number }>(
        'SELECT capacity, active_load FROM users WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (rows[0]) await redis.hset(riderKey(id), rows[0]);
    });
  } catch (err) {
    logger.error({ err, riderId: id }, 'could not copy rider state to redis');
  }
}
