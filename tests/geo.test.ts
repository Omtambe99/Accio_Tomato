import { describe, expect, it } from 'vitest';
import {
  computeEtaSeconds,
  extractCoords,
  haversineMeters,
  isWithinRadius,
  randomPointNear,
  sortStopsByNearest,
} from '../src/utils/geo.js';
import { remainingTrip } from '../src/modules/tracking/eta.js';

const bengaluru = { lat: 12.9716, lng: 77.5946 };
const chennai = { lat: 13.0827, lng: 80.2707 };

describe('geo', () => {
  it('measures distance', () => {
    expect(haversineMeters(bengaluru, bengaluru)).toBe(0);
    expect(haversineMeters(bengaluru, chennai) / 1000).toBeCloseTo(290, -1);
    expect(haversineMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(Math.PI * 6_371_008.8, 0);
  });

  it('checks a radius', () => {
    expect(isWithinRadius(bengaluru, chennai, 250_000)).toBe(false);
    expect(isWithinRadius(bengaluru, chennai, 320_000)).toBe(true);
  });

  it.each([
    [{ lat: 1, lng: 2 }],
    [{ lat: 1, lon: 2 }],
    [{ latitude: 1, longitude: 2 }],
    [{ type: 'Point', coordinates: [2, 1] }],
    [{ location: { lat: 1, lng: 2 } }],
  ])('reads %j', (value) => {
    expect(extractCoords(value)).toEqual({ lat: 1, lng: 2 });
  });

  it.each([null, 'x', {}, { lat: 1 }, { lat: 91, lng: 0 }, { lat: '1', lng: '2' }, { lat: NaN, lng: 0 }])(
    'rejects %j',
    (value) => {
      expect(extractCoords(value)).toBeNull();
    },
  );

  it('computes travel time', () => {
    expect(computeEtaSeconds(25_000, 25)).toBe(3600);
    expect(() => computeEtaSeconds(1, 0)).toThrow(RangeError);
  });

  it('visits the nearest stop first, without changing the input', () => {
    const stops = [3, 1, 2].map((lng) => ({ lat: 0, lng }));
    expect(sortStopsByNearest({ lat: 0, lng: 0 }, stops).map((s) => s.lng)).toEqual([1, 2, 3]);
    expect(stops.map((s) => s.lng)).toEqual([3, 1, 2]);
  });

  it('places random points inside the radius', () => {
    for (let i = 0; i < 200; i++) expect(isWithinRadius(bengaluru, randomPointNear(bengaluru, 1500), 1505)).toBe(true);
  });

  it('shortens the ETA as the rider approaches', () => {
    const order = { status: 'PICKED_UP', pickup_lat: 0, pickup_lng: 0, dropoff_lat: 0, dropoff_lng: 0.05 } as const;
    const far = remainingTrip(order, { lat: 0, lng: 0 });
    const near = remainingTrip(order, { lat: 0, lng: 0.04 });
    expect(near.eta_seconds).toBeGreaterThan(0);
    expect(near.eta_seconds).toBeLessThan(far.eta_seconds!);
    expect(near.distance_meters).toBeLessThan(far.distance_meters!);
    // Before pickup the rider still has to reach the restaurant and collect the food.
    const ready = remainingTrip({ ...order, status: 'READY' }, { lat: 0, lng: 0 });
    expect(ready.eta_seconds).toBe(far.eta_seconds! + 120);
  });
});
