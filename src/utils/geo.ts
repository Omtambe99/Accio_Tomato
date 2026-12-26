export type Coords = { lat: number; lng: number };

const EARTH_RADIUS_M = 6_371_008.8;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineMeters(a: Coords, b: Coords): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  // Rounding can push h just above 1 for antipodal points, which would make asin return NaN.
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function isValidCoords(lat: unknown, lng: unknown): boolean {
  return typeof lat === 'number' && typeof lng === 'number' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/**
 * Reads a position from the shapes clients commonly send: `{lat, lng}`, `{lat, lon}`,
 * `{latitude, longitude}`, GeoJSON `{coordinates: [lng, lat]}`, or any of these under `location`.
 * Returns null when there is no valid position.
 */
export function extractCoords(value: unknown): Coords | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const [geoLng, geoLat] = Array.isArray(v.coordinates) ? v.coordinates : [];
  const lat = v.lat ?? v.latitude ?? geoLat;
  const lng = v.lng ?? v.lon ?? v.longitude ?? geoLng;
  if (lat === undefined && lng === undefined && v.location !== undefined) return extractCoords(v.location);
  return isValidCoords(lat, lng) ? { lat: lat as number, lng: lng as number } : null;
}

export function isWithinRadius(center: Coords, point: Coords, radiusMeters: number): boolean {
  return haversineMeters(center, point) <= radiusMeters;
}

export function computeEtaSeconds(distanceMeters: number, speedKmh: number): number {
  if (!(speedKmh > 0)) throw new RangeError('speedKmh must be positive');
  return Math.round(Math.max(0, distanceMeters) / (speedKmh / 3.6));
}

/** Orders stops by always driving to the closest one left. Does not change the input. */
export function sortStopsByNearest<T extends Coords>(start: Coords, stops: readonly T[]): T[] {
  const remaining = [...stops];
  const route: T[] = [];
  let here = start;
  while (remaining.length > 0) {
    let nearest = 0;
    for (let i = 1; i < remaining.length; i++) {
      if (haversineMeters(here, remaining[i]!) < haversineMeters(here, remaining[nearest]!)) nearest = i;
    }
    const [next] = remaining.splice(nearest, 1);
    route.push(next!);
    here = next!;
  }
  return route;
}

/** A uniformly random point within `radiusMeters` of `center`. */
export function randomPointNear(center: Coords, radiusMeters: number): Coords {
  const distance = radiusMeters * Math.sqrt(Math.random());
  const angle = 2 * Math.PI * Math.random();
  const metersPerDegree = (Math.PI * EARTH_RADIUS_M) / 180;
  const lat = center.lat + (distance * Math.cos(angle)) / metersPerDegree;
  // Clamped so that the longitude step stays finite near the poles.
  const lngScale = Math.max(0.01, Math.cos(toRadians(center.lat)));
  const lng = center.lng + (distance * Math.sin(angle)) / (metersPerDegree * lngScale);
  return { lat: Math.min(90, Math.max(-90, lat)), lng: ((lng + 540) % 360) - 180 };
}
