import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll } from 'vitest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { closeRedis } from '../src/config/redis.js';
import { dispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import type { OrderStatus } from '../src/modules/orders/orders.state.js';
import { syncRiderState } from '../src/modules/riders/riders.store.js';
import { signToken } from '../src/modules/auth/token.js';

export const app = createApp();
export const NEAR = { lat: 12.9716, lng: 77.5946 };

afterAll(async () => {
  await dispatchQueue.close();
  await pool.end();
  await closeRedis();
});

export type Actor = { id: string; token: string };

export async function createActors() {
  const res = await request(app)
    .post('/api/eval/actors')
    .send({ riders: 2, restaurants: 2, customers: 2, near: NEAR, rider_capacity: 2 })
    .expect(201);
  return res.body as { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] };
}

export async function createAdmin(): Promise<Actor> {
  const id = randomUUID();
  await pool.query(`INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, '!', 'Admin', 'admin')`, [
    id,
    `${id}@test.invalid`,
  ]);
  return { id, token: signToken({ id, role: 'admin' }) };
}

export const post = (path: string, actor: Actor | null, body: object = {}) => {
  const req = request(app).post(path);
  if (actor) req.set('Authorization', `Bearer ${actor.token}`);
  return req.send(body);
};
export const get = (path: string, actor: Actor) =>
  request(app).get(path).set('Authorization', `Bearer ${actor.token}`);
export const setStatus = (orderId: string, status: string, actor: Actor) =>
  post(`/api/orders/${orderId}/status`, actor, { status });

/** Stands in for the payment webhook, which does not exist yet. */
export const markPaid = (orderId: string) =>
  pool.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [orderId]);

/** Stands in for a rider accepting an offer, which does not exist yet. */
export async function assignRider(orderId: string, riderId: string): Promise<void> {
  await pool.query('UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1', [orderId, riderId]);
  await pool.query('UPDATE users SET active_load = active_load + 1 WHERE id = $1', [riderId]);
  await pool.query(
    `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'ACCEPTED', now())`,
    [orderId, riderId],
  );
  await syncRiderState(riderId);
}

/** Creates an order and moves it to `status` through the API, assigning `rider` when one is needed. */
export async function orderAt(
  status: OrderStatus,
  a: { customer: Actor; restaurant: Actor; rider: Actor },
): Promise<string> {
  const res = await post('/api/orders', a.customer, { restaurant_id: a.restaurant.id, total: 250 }).expect(201);
  const id: string = res.body.id;
  await markPaid(id);
  const steps: [OrderStatus, Actor][] = [
    ['ACCEPTED', a.restaurant],
    ['READY', a.restaurant],
    ['PICKED_UP', a.rider],
    ['DELIVERED', a.rider],
  ];
  if (status === 'CANCELLED') await setStatus(id, 'CANCELLED', a.customer).expect(200);
  else if (status !== 'PLACED') {
    for (const [step, actor] of steps) {
      if (step === 'PICKED_UP') await assignRider(id, a.rider.id);
      await setStatus(id, step, actor).expect(200);
      if (step === status) break;
    }
  }
  return id;
}
