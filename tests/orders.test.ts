import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { dispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import { ORDER_STATUSES, type OrderStatus } from '../src/modules/orders/orders.state.js';
import { type Actor, assignRider, createActors, createAdmin, get, markPaid, orderAt, post, setStatus } from './helpers.js';

let customer: Actor, stranger: Actor, restaurant: Actor, otherRestaurant: Actor, admin: Actor;

beforeAll(async () => {
  const actors = await createActors();
  [customer, stranger] = actors.customers as [Actor, Actor];
  [restaurant, otherRestaurant] = actors.restaurants as [Actor, Actor];
  admin = await createAdmin();
});

const newRider = async () => (await createActors()).riders[0]!;
const people = async () => ({ customer, restaurant, rider: await newRider() });
const place = (body: object = {}, actor = customer) =>
  post('/api/orders', actor, { restaurant_id: restaurant.id, ...body });
const loadOf = async (riderId: string) => ({
  postgres: (await pool.query('SELECT active_load FROM users WHERE id = $1', [riderId])).rows[0].active_load as number,
  redis: Number(await redis.hget(`rider:meta:${riderId}`, 'active_load')),
});

describe('creating orders', () => {
  it('accepts a minimal body and fills in the rest', async () => {
    const { body } = await place().expect(201);
    expect(body).toMatchObject({ status: 'PLACED', payment_status: 'PENDING', rider_id: null });
    expect(body.id).toEqual(expect.any(String));
    expect(body.total).toBeGreaterThan(0);
    expect(body.eta_seconds).toBeGreaterThan(0);
    expect(body).not.toHaveProperty('idempotency_key');
    const { rows } = await pool.query('SELECT lat, lng FROM users WHERE id = $1', [restaurant.id]);
    expect([body.pickup_lat, body.pickup_lng]).toEqual([rows[0].lat, rows[0].lng]);
  });

  it('adds up item prices, and prefers an explicit total', async () => {
    const items = [{ name: 'Dosa', qty: 2, price: 60.25 }, { name: 'Tea', unit_price: 15 }];
    expect((await place({ items }).expect(201)).body.total).toBe(135.5);
    expect((await place({ items, total: 99.5 }).expect(201)).body.total).toBe(99.5);
  });

  it.each([
    [{ dropoff: { lat: 12.9, lng: 77.6 } }],
    [{ dropoff_lat: 12.9, dropoff_lng: 77.6 }],
    [{ delivery_address: { street: 'MG Road', lat: 12.9, lng: 77.6 } }],
    [{ dropoffLocation: { latitude: 12.9, longitude: 77.6 } }],
  ])('reads the drop-off from %j', async (body) => {
    expect((await place(body).expect(201)).body).toMatchObject({ dropoff_lat: 12.9, dropoff_lng: 77.6 });
  });

  it.each([
    [{ total: -1 }],
    [{ total: '250' }],
    [{ items: [] }],
    [{ items: 'pizza' }],
    [{ items: [{ name: 'x', quantity: 0 }] }],
    [{ items: [{ name: 'x', price: -5 }] }],
    [{ items: [{ name: 'x', quantity: 1000, price: 9_999_999 }] }],
    [{ dropoff: { lat: 200, lng: 0 } }],
    [{ dropoff_lat: 12.9 }],
    [{ delivery_address: { street: 'x', lat: 12.9 } }],
    [{ restaurant_id: 'nope' }],
  ])('rejects %j', async (body) => {
    expect((await place(body).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
  });

  it('checks who is ordering, and from where', async () => {
    await post('/api/orders', null, {}).expect(401);
    await place({}, restaurant).expect(403);
    await place({ restaurant_id: randomUUID() }).expect(404);
    await place({ restaurant_id: customer.id }).expect(404);
    const res = await place({ customer_id: customer.id }, admin).expect(201);
    expect(res.body.customer_id).toBe(customer.id);
  });
});

describe('idempotency', () => {
  const count = async (key: string) =>
    Number((await pool.query('SELECT count(*) FROM orders WHERE idempotency_key LIKE $1', [`%:${key}`])).rows[0].count);

  it('returns the first order on a repeat', async () => {
    const key = randomUUID();
    const first = await place({ total: 100 }).set('Idempotency-Key', key).expect(201);
    const second = await place({ total: 100 }).set('idempotency-key', key).expect(200);
    expect(second.body).toMatchObject({ id: first.body.id, status: 'PLACED', total: 100 });
    expect(await count(key)).toBe(1);
  });

  it('creates one order from 25 parallel requests', async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 25 }, () => place().set('Idempotency-Key', key)));
    expect(results.map((r) => r.status).sort()).toEqual([...Array(24).fill(200), 201]);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await count(key)).toBe(1);
  });

  it('keeps two customers with the same key apart', async () => {
    const key = randomUUID();
    const mine = await place().set('Idempotency-Key', key).expect(201);
    const theirs = await place({}, stranger).set('Idempotency-Key', key).expect(201);
    expect(theirs.body.id).not.toBe(mine.body.id);
  });
});

describe('reading orders', () => {
  it('is limited to the people involved', async () => {
    const p = await people();
    const id = await orderAt('PICKED_UP', p);
    for (const actor of [customer, restaurant, p.rider, admin]) await get(`/api/orders/${id}`, actor).expect(200);
    for (const actor of [stranger, otherRestaurant, await newRider()]) {
      await get(`/api/orders/${id}`, actor).expect(403);
    }
    await get(`/api/orders/${randomUUID()}`, customer).expect(404);
    await get('/api/orders/123', customer).expect(400);
  });
});

describe('state machine', () => {
  it('runs from PLACED to DELIVERED, with an audit trail', async () => {
    const p = await people();
    const id = await orderAt('DELIVERED', p);
    const { body } = await get(`/api/orders/${id}`, customer).expect(200);
    expect(body.status).toBe('DELIVERED');
    expect(body.eta_seconds).toBe(0);
    expect(body.status_history.map((h: { to: string }) => h.to)).toEqual([
      'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED',
    ]);
    const times = ['created_at', 'accepted_at', 'ready_at', 'picked_up_at', 'delivered_at'].map((k) => Date.parse(body[k]));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(await loadOf(p.rider.id)).toEqual({ postgres: 0, redis: 0 });
  });

  it('needs payment before acceptance, and accepts twice without a change', async () => {
    const { body: order } = await place().expect(201);
    const unpaid = await setStatus(order.id, 'ACCEPTED', restaurant).expect(409);
    expect(unpaid.body.error.code).toBe('PAYMENT_REQUIRED');
    await markPaid(order.id);
    await setStatus(order.id, 'ACCEPTED', restaurant).expect(200);
    const again = await setStatus(order.id, 'accepted', restaurant).expect(200);
    expect(again.body.status_history).toHaveLength(2);
  });

  const legal = new Set([
    'PLACED>ACCEPTED', 'ACCEPTED>ACCEPTED', 'ACCEPTED>READY', 'READY>PICKED_UP', 'PICKED_UP>DELIVERED',
    'PLACED>CANCELLED', 'ACCEPTED>CANCELLED', 'READY>CANCELLED',
  ]);

  it.each(ORDER_STATUSES)('rejects every illegal move from %s, even for an admin', async (from) => {
    const id = await orderAt(from, await people());
    for (const to of ORDER_STATUSES) {
      if (legal.has(`${from}>${to}`)) continue;
      const { body } = await setStatus(id, to, admin).expect(409);
      const lateCancel = to === 'CANCELLED' && ['PICKED_UP', 'DELIVERED'].includes(from);
      expect(body.error.code).toBe(lateCancel ? 'INVALID_TRANSITION' : 'INVALID_STATE_TRANSITION');
    }
    expect((await get(`/api/orders/${id}`, admin)).body.status).toBe(from);
  });

  it('checks the role for each move', async () => {
    const p = await people();
    const at = (s: OrderStatus) => orderAt(s, p);
    await setStatus(await at('PLACED'), 'ACCEPTED', customer).expect(403);
    await setStatus(await at('PLACED'), 'ACCEPTED', otherRestaurant).expect(403);
    await setStatus(await at('ACCEPTED'), 'READY', customer).expect(403);
    const ready = await at('READY');
    await setStatus(ready, 'PICKED_UP', p.rider).expect(403); // not assigned yet
    const noRider = await setStatus(ready, 'PICKED_UP', admin).expect(409);
    expect(noRider.body.error.code).toBe('RIDER_NOT_ASSIGNED');
    await assignRider(ready, p.rider.id);
    await setStatus(ready, 'PICKED_UP', restaurant).expect(403);
    await setStatus(ready, 'CANCELLED', p.rider).expect(403);
    await setStatus(ready, 'FLYING', restaurant).expect(400);
  });

  it('queues one dispatch job when an order becomes READY', async () => {
    const id = await orderAt('READY', await people());
    const job = await dispatchQueue.getJob(`dispatch-${id}-0`);
    expect(job?.data).toEqual({ orderId: id });
  });

  it('cancels offers and frees the rider', async () => {
    const p = await people();
    const id = await orderAt('READY', p);
    await assignRider(id, p.rider.id);
    expect(await loadOf(p.rider.id)).toEqual({ postgres: 1, redis: 1 });
    await setStatus(id, 'CANCELLED', customer).expect(200);
    expect(await loadOf(p.rider.id)).toEqual({ postgres: 0, redis: 0 });
    const { rows } = await pool.query('SELECT status FROM dispatch_offers WHERE order_id = $1', [id]);
    expect(rows).toEqual([{ status: 'CANCELLED' }]);
  });

  it('frees the rider once when deliveries race', async () => {
    const p = await people();
    const first = await orderAt('PICKED_UP', p);
    await orderAt('PICKED_UP', p);
    const results = await Promise.all(Array.from({ length: 10 }, () => setStatus(first, 'DELIVERED', p.rider)));
    expect(results.map((r) => r.status).sort()).toEqual([200, ...Array(9).fill(409)]);
    expect(await loadOf(p.rider.id)).toEqual({ postgres: 1, redis: 1 });
  });

  it('lets one side win when READY and CANCELLED race', async () => {
    const id = await orderAt('ACCEPTED', await people());
    await Promise.all([setStatus(id, 'READY', restaurant), setStatus(id, 'CANCELLED', customer)]);
    const { body } = await get(`/api/orders/${id}`, customer);
    expect(body.status).toBe('CANCELLED'); // legal both before and after READY
    expect(body.cancelled_at).not.toBeNull();
  });
});

describe('database invariants', () => {
  it('refuse what the application should never do', async () => {
    const p = await people();
    const id = await orderAt('READY', p);
    const offer = (status: string) =>
      pool.query(`INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, $3, now())`, [
        id, p.rider.id, status,
      ]);
    for (const status of ['PENDING', 'ACCEPTED']) {
      await offer(status);
      await expect(offer(status)).rejects.toMatchObject({ code: '23505' });
    }
    await expect(
      pool.query('UPDATE users SET active_load = capacity + 1 WHERE id = $1', [p.rider.id]),
    ).rejects.toMatchObject({ constraint: 'users_load_within_capacity' });
    await expect(pool.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [id])).rejects.toMatchObject({
      constraint: 'orders_pickup_requires_rider',
    });
    const { body: unpaid } = await place().expect(201);
    await expect(
      pool.query(`UPDATE orders SET status = 'ACCEPTED' WHERE id = $1`, [unpaid.id]),
    ).rejects.toMatchObject({ constraint: 'orders_progress_requires_payment' });
  });
});
