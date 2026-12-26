import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { canBatch, type Candidate, rankCandidates } from '../src/modules/dispatch/candidates.js';
import { recoverDispatch } from '../src/modules/dispatch/dispatch.recovery.js';
import { startDispatchWorkers } from '../src/modules/dispatch/dispatch.worker.js';
import { expireOffer } from '../src/modules/dispatch/offers.service.js';
import { surgeMultiplier, surgeScore } from '../src/modules/dispatch/surge.js';
import { filterOnline, sweepOfflineRiders } from '../src/modules/riders/riders.store.js';
import { type Actor, createActors, createAdmin, get, markPaid, post, setStatus, until } from './helpers.js';

let stopWorkers: () => Promise<void>;
beforeAll(() => {
  stopWorkers = startDispatchWorkers();
});
afterAll(() => stopWorkers());

type Spot = { lat: number; lng: number };
type Rider = Actor & { capacity: number };
type Offer = { offer_id: string; order_id: string; expires_at: string };

// Each test gets its own city, too far from the others for their riders to matter.
let city = 0;
const nextCity = (): Spot => ({ lat: 10 + city++, lng: 20 });

async function world(riders: number, capacity = 2) {
  const near = nextCity();
  const actors = await createActors({ riders, restaurants: 1, customers: 1, near, rider_capacity: capacity });
  return { near, riders: actors.riders as Rider[], restaurant: actors.restaurants[0]!, customer: actors.customers[0]! };
}
type World = Awaited<ReturnType<typeof world>>;

const ping = (rider: Actor, spot: Spot) => post(`/api/riders/${rider.id}/location`, rider, spot);
const accept = (rider: Actor, offerId: string) => post(`/api/riders/${rider.id}/offers/${offerId}/accept`, rider);
const offersOf = async (rider: Actor): Promise<Offer[]> =>
  (await get(`/api/riders/${rider.id}/offers`, rider).expect(200)).body.offers;

async function readyOrder(w: World, body: object = {}): Promise<string> {
  const res = await post('/api/orders', w.customer, { restaurant_id: w.restaurant.id, ...body }).expect(201);
  await markPaid(res.body.id);
  await setStatus(res.body.id, 'ACCEPTED', w.restaurant).expect(200);
  await setStatus(res.body.id, 'READY', w.restaurant).expect(200);
  return res.body.id;
}

/** Waits until some rider holds an open offer for the order. */
const offerFor = (w: World, orderId: string, notTo: string[] = []) =>
  until(async () => {
    for (const rider of w.riders.filter((r) => !notTo.includes(r.id))) {
      const offer = (await offersOf(rider)).find((o) => o.order_id === orderId);
      if (offer) return { rider, offer };
    }
    return null;
  });

const loadOf = async (rider: Actor): Promise<number> =>
  (await pool.query('SELECT active_load FROM users WHERE id = $1', [rider.id])).rows[0].active_load;

describe('rider locations', () => {
  it('stores a ping in Redis only', async () => {
    const [rider] = (await world(1)).riders as [Rider];
    const spot = { lat: 5.5, lng: 6.6 };
    await ping(rider, spot).expect(200);
    const [position] = await redis.geopos('riders:geo', rider.id);
    expect(Number(position![1])).toBeCloseTo(5.5, 4);
    expect(await redis.hgetall(`rider:meta:${rider.id}`)).toMatchObject({ lat: '5.5', lng: '6.6' });
    const { rows } = await pool.query('SELECT lat FROM users WHERE id = $1', [rider.id]);
    expect(rows[0].lat).not.toBe(5.5);
    await post(`/api/riders/${rider.id}/location`, rider, { latitude: 1, longitude: 2 }).expect(200);
    await ping(rider, { lat: 89.9, lng: 0 }).expect(200); // valid, though Redis GEO stops at 85.05
  });

  it('rejects bad coordinates and other riders', async () => {
    const [a, b] = (await world(2)).riders as [Rider, Rider];
    for (const body of [{}, { lat: 91, lng: 0 }, { lat: 0, lng: 181 }, { lat: '1', lng: 2 }, { lat: 1 }]) {
      await post(`/api/riders/${a.id}/location`, a, body).expect(400);
    }
    await post(`/api/riders/${a.id}/location`, b, { lat: 1, lng: 1 }).expect(403);
    await get(`/api/riders/${a.id}/offers`, b).expect(403);
    const admin = await createAdmin();
    await post(`/api/riders/${a.id}/location`, admin, { lat: 1, lng: 1 }).expect(200);
    await post(`/api/riders/${randomUUID()}/location`, admin, { lat: 1, lng: 1 }).expect(404);
  });

  it('takes a rider offline after 60 seconds of silence', async () => {
    const [silent, active] = (await world(2)).riders as [Rider, Rider];
    await redis.zadd('riders:heartbeat', Date.now() - 61_000, silent.id);
    expect(await filterOnline([silent.id, active.id])).toEqual(new Set([active.id]));
    await sweepOfflineRiders();
    expect(await redis.geopos('riders:geo', silent.id, active.id)).toEqual([null, expect.any(Array)]);
    await ping(silent, { lat: 1, lng: 1 }).expect(200);
    expect(await filterOnline([silent.id])).toEqual(new Set([silent.id]));
  });
});

describe('offers', () => {
  it('go to the nearest rider, in the exact contract shape', async () => {
    const w = await world(3);
    const { body: probe } = await post('/api/orders', w.customer, { restaurant_id: w.restaurant.id }).expect(201);
    const pickup = { lat: probe.pickup_lat, lng: probe.pickup_lng };
    const [far, nearest, middle] = w.riders as [Rider, Rider, Rider];
    await ping(far, { ...pickup, lat: pickup.lat + 0.02 });
    await ping(nearest, { ...pickup, lat: pickup.lat + 0.001 });
    await ping(middle, { ...pickup, lat: pickup.lat + 0.01 });
    const id = await readyOrder(w);
    const { rider, offer } = await offerFor(w, id);
    expect(rider.id).toBe(nearest.id);
    expect(offer).toEqual({ offer_id: expect.any(String), order_id: id, expires_at: expect.any(String) });
  });

  it('assign the rider once, however often accept is sent', async () => {
    const w = await world(2);
    const id = await readyOrder(w);
    const { rider, offer } = await offerFor(w, id);
    const results = await Promise.all(Array.from({ length: 10 }, () => accept(rider, offer.offer_id)));
    expect(results.map((r) => r.status).sort()).toEqual([200, ...Array(9).fill(409)]);
    const lost = results.find((r) => r.status === 409)!;
    expect(lost.body.error.code).toBe('OFFER_NOT_AVAILABLE');
    expect(await loadOf(rider)).toBe(1);
    expect(await offersOf(rider)).toEqual([]);
    expect(await redis.smembers(`rider:active_orders:${rider.id}`)).toEqual([id]);
    await setStatus(id, 'PICKED_UP', rider).expect(200);
    await setStatus(id, 'DELIVERED', rider).expect(200);
    expect(await loadOf(rider)).toBe(0);
    expect(await redis.smembers(`rider:active_orders:${rider.id}`)).toEqual([]);
  });

  it('cannot be accepted by another rider', async () => {
    const w = await world(2);
    const { rider, offer } = await offerFor(w, await readyOrder(w));
    const other = w.riders.find((r) => r.id !== rider.id)!;
    await accept(other, offer.offer_id).expect(404);
    await post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, other).expect(403);
  });

  it('move to the next rider after the timeout, and can no longer be accepted', async () => {
    const w = await world(2);
    const id = await readyOrder(w);
    const first = await offerFor(w, id);
    const second = await offerFor(w, id, [first.rider.id]);
    const late = await accept(first.rider, first.offer.offer_id).expect(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    await accept(second.rider, second.offer.offer_id).expect(200);
    const { rows } = await pool.query(
      'SELECT status, attempt_number FROM dispatch_offers WHERE order_id = $1 ORDER BY attempt_number', [id]);
    expect(rows).toEqual([
      { status: 'EXPIRED', attempt_number: 1 },
      { status: 'ACCEPTED', attempt_number: 2 },
    ]);
  });

  it('move on at once when declined', async () => {
    const w = await world(2);
    const id = await readyOrder(w);
    const first = await offerFor(w, id);
    await post(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/decline`, first.rider).expect(200);
    const second = await offerFor(w, id);
    expect(second.rider.id).not.toBe(first.rider.id);
  });

  it('have one outcome when accept races with the timeout', async () => {
    const w = await world(8);
    const ids = await Promise.all(Array.from({ length: 8 }, () => readyOrder(w)));
    await Promise.all(
      ids.map(async (id) => {
        const { rider, offer } = await offerFor(w, id);
        const [accepted] = await Promise.all([accept(rider, offer.offer_id), expireOffer(offer.offer_id)]);
        const { rows } = await pool.query('SELECT status FROM dispatch_offers WHERE id = $1', [offer.offer_id]);
        expect(rows[0].status).toBe(accepted.status === 200 ? 'ACCEPTED' : 'EXPIRED');
      }),
    );
  });

  it('do not deadlock when accept races with a cancellation', async () => {
    const w = await world(6);
    for (let i = 0; i < 6; i++) {
      const id = await readyOrder(w);
      const { rider, offer } = await offerFor(w, id);
      const [accepted, cancelled] = await Promise.all([
        accept(rider, offer.offer_id),
        setStatus(id, 'CANCELLED', w.customer),
      ]);
      expect(cancelled.status).toBe(200);
      expect([200, 409]).toContain(accepted.status);
      expect(await loadOf(rider)).toBe(0);
    }
  });

  it('skip a rider who went silent', async () => {
    const w = await world(2);
    const [silent, active] = w.riders as [Rider, Rider];
    await redis.zadd('riders:heartbeat', Date.now() - 61_000, silent.id);
    expect((await offerFor(w, await readyOrder(w))).rider.id).toBe(active.id);
  });

  it('wait for a rider to appear, and widen the search', async () => {
    const w = await world(1);
    const rider = w.riders[0]!;
    await redis.zrem('riders:geo', rider.id);
    const id = await readyOrder(w);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await offersOf(rider)).toEqual([]);
    await ping(rider, { ...w.near, lat: w.near.lat + 0.15 }).expect(200); // about 17 km away
    expect((await offerFor(w, id)).rider.id).toBe(rider.id);
  });

  it('come back after the jobs are lost', async () => {
    const w = await world(1);
    const id = await readyOrder(w);
    const { offer } = await offerFor(w, id);
    await accept(w.riders[0]!, offer.offer_id).expect(200);
    // An order that became READY just before a crash: committed, but never queued.
    const { rows } = await pool.query(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, items, ready_at,
                           pickup_lat, pickup_lng, dropoff_lat, dropoff_lng)
       SELECT customer_id, restaurant_id, 'READY', 'PAID', total, items, now(),
              pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders WHERE id = $1 RETURNING id`, [id]);
    await recoverDispatch();
    expect((await offerFor(w, rows[0].id)).rider.id).toBe(w.riders[0]!.id);
  });
});

describe('capacity', () => {
  it('is never exceeded, and no order gets two riders, under load', async () => {
    const w = await world(10, 2);
    const ids = await Promise.all(Array.from({ length: 30 }, () => readyOrder(w)));
    const count = async () =>
      Number((await pool.query('SELECT count(*) FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL', [ids])).rows[0].count);
    // Every rider accepts everything they are offered, twice, until all places are taken.
    await until(async () => {
      await Promise.all(
        w.riders.map(async (rider) => {
          const offers = await offersOf(rider);
          await Promise.all(offers.flatMap((o) => [accept(rider, o.offer_id), accept(rider, o.offer_id)]));
        }),
      );
      return (await count()) >= 20;
    }, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await count()).toBe(20);
    const { rows } = await pool.query(
      `SELECT u.active_load, count(o.id)::int AS orders FROM users u JOIN orders o ON o.rider_id = u.id
       WHERE u.id = ANY($1) GROUP BY u.id`, [w.riders.map((r) => r.id)]);
    expect(rows).toEqual(Array(10).fill({ active_load: 2, orders: 2 }));
    const { rows: twice } = await pool.query(
      `SELECT order_id FROM dispatch_offers WHERE order_id = ANY($1) AND status = 'ACCEPTED'
       GROUP BY order_id HAVING count(*) > 1`, [ids]);
    expect(twice).toEqual([]);
  });
});

describe('batching and surge', () => {
  const at = (lng: number, lat = 0): Spot => ({ lat, lng });
  const km = (n: number) => n / 111.2;
  const rider = (over: Partial<Candidate>): Candidate => ({
    id: 'r', position: at(0), distanceKm: 1, capacity: 2, commitments: 0, stops: [], ...over,
  });
  const busy = (dropoff: Spot, over: Partial<Candidate> = {}) =>
    rider({ commitments: 1, stops: [{ status: 'READY', pickup: at(0), dropoff }], ...over });

  it('batches orders on one route only', () => {
    const trip = { pickup: at(km(0.5)), dropoff: at(km(6)) };
    expect(canBatch(busy(at(km(5))), trip)).toBe(true); // same direction
    expect(canBatch(busy(at(km(-5))), trip)).toBe(false); // opposite direction
    expect(canBatch(busy(at(km(5))), { ...trip, pickup: at(km(2)) })).toBe(false); // restaurants too far apart
    const left = busy(at(km(5)), { position: at(km(3)) });
    left.stops[0]!.status = 'PICKED_UP';
    expect(canBatch(left, trip)).toBe(false); // already driving away
  });

  it('prefers free riders, then batches, and never picks a full one', () => {
    const trip = { pickup: at(0), dropoff: at(km(5)) };
    const ranked = rankCandidates(
      [
        busy(at(km(5)), { id: 'batch', distanceKm: 0.1 }),
        busy(at(km(5)), { id: 'full', distanceKm: 0.1, capacity: 1 }),
        busy(at(km(-5)), { id: 'wrong-way', distanceKm: 0.1 }),
        rider({ id: 'free-far', distanceKm: 2 }),
        rider({ id: 'free-near', distanceKm: 1 }),
      ],
      trip,
    );
    expect(ranked.map((r) => r.id)).toEqual(['free-near', 'free-far', 'batch']);
  });

  it('gives batched orders one group', async () => {
    const w = await world(1);
    const [a, b] = [await readyOrder(w), await readyOrder(w)];
    for (const id of [a, b]) await accept(w.riders[0]!, (await offerFor(w, id)).offer.offer_id).expect(200);
    const { rows } = await pool.query('SELECT DISTINCT batch_group_id FROM orders WHERE id = ANY($1)', [[a, b]]);
    expect(rows).toEqual([{ batch_group_id: expect.any(String) }]);
  });

  it('computes surge and records it on the order', async () => {
    expect(surgeScore(6, 3)).toBe(2);
    expect(surgeScore(4, 0)).toBe(4);
    expect([0.5, 1, 3, 100].map(surgeMultiplier)).toEqual([1, 1, 1.5, 2]);

    const w = await world(1);
    await redis.zrem('riders:geo', w.riders[0]!.id);
    const ids = await Promise.all(Array.from({ length: 4 }, () => readyOrder(w)));
    await until(async () => (await redis.zmscore('orders:waiting:geo', ...ids)).every((s) => s !== null));
    await ping(w.riders[0]!, w.near).expect(200);
    const { order_id } = await until(async () => (await offersOf(w.riders[0]!))[0]);
    const { body } = await get(`/api/orders/${order_id}`, w.customer).expect(200);
    expect(body.surge_multiplier).toBeGreaterThan(1);
  });
});
