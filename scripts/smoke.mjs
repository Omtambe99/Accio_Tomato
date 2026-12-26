// End-to-end check of a running server over HTTP. Usage: npm run smoke
// It writes to DATABASE_URL directly to stand in for payment and dispatch, which are not built yet.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const BASE = process.env.BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

async function call(method, path, { token, body, headers } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function step(name, fn) {
  await fn();
  console.log(`ok  ${name}`);
}

async function main() {
  await db.connect();
  let customer, restaurant, rider, order;
  const move = (status, actor) =>
    call('POST', `/api/orders/${order.id}/status`, { token: actor.token, body: { status } });
  const expectMove = async (status, actor, expected, code) => {
    const res = await move(status, actor);
    assert.equal(res.status, expected, `${status}: ${JSON.stringify(res.body)}`);
    if (code) assert.equal(res.body.error.code, code);
    else assert.equal(res.body.status, status);
  };

  await step('health and docs', async () => {
    assert.deepEqual((await call('GET', '/health')).body.checks, { postgres: true, redis: true });
    assert.match((await call('GET', '/openapi.json')).body.openapi, /^3\.0/);
    assert.equal((await fetch(`${BASE}/docs/`)).status, 200);
  });

  await step('POST /api/eval/actors', async () => {
    const res = await call('POST', '/api/eval/actors', {
      body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    assert.equal(res.status, 201);
    assert.deepEqual(Object.keys(res.body.riders[0]).sort(), ['capacity', 'id', 'token']);
    [rider] = res.body.riders;
    [restaurant] = res.body.restaurants;
    [customer] = res.body.customers;
  });

  await step('20 parallel POST /api/orders with one Idempotency-Key create one order', async () => {
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        call('POST', '/api/orders', {
          token: customer.token,
          headers: { 'Idempotency-Key': key },
          body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 80 }] },
        }),
      ),
    );
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 200).length, 19);
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
    order = results[0].body;
    assert.equal(order.total, 160);
  });

  await step('illegal and unpaid moves are rejected', async () => {
    await expectMove('DELIVERED', restaurant, 409, 'INVALID_STATE_TRANSITION');
    await expectMove('ACCEPTED', restaurant, 409, 'PAYMENT_REQUIRED');
  });

  await step('PLACED to READY after payment', async () => {
    await db.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [order.id]);
    await expectMove('ACCEPTED', restaurant, 200);
    await expectMove('ACCEPTED', restaurant, 200);
    await expectMove('READY', restaurant, 200);
    await expectMove('PLACED', restaurant, 409, 'INVALID_STATE_TRANSITION');
  });

  await step('READY to DELIVERED by the assigned rider', async () => {
    await expectMove('PICKED_UP', rider, 403, 'FORBIDDEN');
    await db.query('UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1', [order.id, rider.id]);
    await db.query('UPDATE users SET active_load = 1 WHERE id = $1', [rider.id]);
    await expectMove('PICKED_UP', rider, 200);
    await expectMove('CANCELLED', customer, 409, 'INVALID_TRANSITION');
    await expectMove('DELIVERED', rider, 200);
    const { rows } = await db.query('SELECT active_load FROM users WHERE id = $1', [rider.id]);
    assert.equal(rows[0].active_load, 0);
  });

  await step('GET /api/orders/:id shows the whole history', async () => {
    const { body } = await call('GET', `/api/orders/${order.id}`, { token: customer.token });
    assert.equal(body.status_history.map((h) => h.to).join(' '), 'PLACED ACCEPTED READY PICKED_UP DELIVERED');
  });

  console.log('Smoke test passed');
}

try {
  await main();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await db.end();
}
