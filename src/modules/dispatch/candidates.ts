import { pool } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import { type Coords, haversineMeters, isWithinRadius, sortStopsByNearest } from '../../utils/geo.js';
import { filterOnline, geoIndexLat, RIDERS_GEO_KEY } from '../riders/riders.store.js';

const MAX_PICKUP_GAP_M = 1_500;
const MAX_DETOUR_M = 2_500;
const MAX_CANDIDATES = 500;
/** A rider who declined or missed an order may be offered it again after this long. */
const EXCLUDED_FOR = '5 minutes';

/** An order the rider is carrying, has accepted, or is being offered right now. */
export type Stop = { status: 'READY' | 'PICKED_UP'; pickup: Coords; dropoff: Coords };
export type Candidate = {
  id: string;
  position: Coords;
  distanceKm: number;
  capacity: number;
  /** Accepted orders plus open offers. An open offer already claims a place. */
  commitments: number;
  stops: Stop[];
};
export type Trip = { pickup: Coords; dropoff: Coords };

function routeMeters(start: Coords, stops: Coords[]): number {
  let total = 0;
  let here = start;
  for (const stop of stops) {
    total += haversineMeters(here, stop);
    here = stop;
  }
  return total;
}

/**
 * Whether one trip can serve the rider's current orders and this one: the pickups are close
 * together, and visiting every drop-off adds little to the longest drive needed anyway.
 */
export function canBatch(rider: Candidate, trip: Trip): boolean {
  const pickupsAreClose = rider.stops.every((stop) =>
    // Once food is picked up the rider has left the restaurant, so their own position counts.
    isWithinRadius(stop.status === 'PICKED_UP' ? rider.position : stop.pickup, trip.pickup, MAX_PICKUP_GAP_M),
  );
  if (!pickupsAreClose) return false;
  const dropoffs = [...rider.stops.map((stop) => stop.dropoff), trip.dropoff];
  const together = routeMeters(trip.pickup, sortStopsByNearest(trip.pickup, dropoffs));
  const longestAlone = Math.max(...dropoffs.map((d) => haversineMeters(trip.pickup, d)));
  return together - longestAlone < MAX_DETOUR_M;
}

/**
 * Free riders first, then riders who can batch this order. `candidates` must be sorted by distance,
 * as Redis returns them. One pass keeps that order within each group, so nothing is sorted again.
 */
export function rankCandidates(candidates: Candidate[], trip: Trip): Candidate[] {
  const free: Candidate[] = [];
  const batching: Candidate[] = [];
  for (const c of candidates) {
    if (c.commitments >= c.capacity) continue;
    if (c.commitments === 0) free.push(c);
    else if (canBatch(c, trip)) batching.push(c);
  }
  return [...free, ...batching];
}

export type NearbyRider = { id: string; distanceKm: number; position: Coords };

/** Online riders within the radius, nearest first. Reads Redis only. */
export async function findNearbyRiders(center: Coords, radiusKm: number): Promise<NearbyRider[]> {
  const found = (await redis.call(
    'GEOSEARCH', RIDERS_GEO_KEY, 'FROMLONLAT', center.lng, geoIndexLat(center.lat),
    'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', MAX_CANDIDATES, 'WITHCOORD', 'WITHDIST',
  )) as [id: string, distance: string, position: [lng: string, lat: string]][];
  const online = await filterOnline(found.map(([id]) => id));
  return found
    .filter(([id]) => online.has(id))
    .map(([id, distance, [lng, lat]]) => ({
      id,
      distanceKm: Number(distance),
      position: { lat: Number(lat), lng: Number(lng) },
    }));
}

type RiderRow = Pick<Candidate, 'id' | 'capacity' | 'commitments' | 'stops'>;

/** Adds each rider's current orders, and drops riders recently excluded from this order. */
export async function loadCandidates(orderId: string, nearby: NearbyRider[]): Promise<Candidate[]> {
  if (nearby.length === 0) return [];
  const { rows } = await pool.query<RiderRow>(
    `SELECT u.id, u.capacity, u.active_load + count(*) FILTER (WHERE s.offered)::int AS commitments,
            COALESCE(jsonb_agg(jsonb_build_object(
              'status', s.status,
              'pickup', jsonb_build_object('lat', s.pickup_lat, 'lng', s.pickup_lng),
              'dropoff', jsonb_build_object('lat', s.dropoff_lat, 'lng', s.dropoff_lng)
            )) FILTER (WHERE s.status IS NOT NULL), '[]') AS stops
     FROM users u
     LEFT JOIN LATERAL (
       SELECT false AS offered, o.status, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
       FROM orders o WHERE o.rider_id = u.id AND o.status IN ('READY', 'PICKED_UP')
       UNION ALL
       SELECT true, o.status, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
       FROM dispatch_offers f JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = u.id AND f.status = 'PENDING' AND f.expires_at > now()
     ) s ON true
     WHERE u.id = ANY($1) AND u.role = 'rider'
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers x
         WHERE x.order_id = $2 AND x.rider_id = u.id AND x.status IN ('EXPIRED', 'DECLINED')
           AND x.responded_at > now() - $3::interval)
     GROUP BY u.id`,
    [nearby.map((r) => r.id), orderId, EXCLUDED_FOR],
  );
  const riders = new Map(rows.map((r) => [r.id, r]));
  return nearby.flatMap((n) => {
    const rider = riders.get(n.id);
    return rider ? [{ ...n, ...rider }] : [];
  });
}
