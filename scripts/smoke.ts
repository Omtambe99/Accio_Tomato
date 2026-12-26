// End-to-end check of a running server. Usage: npm run smoke
// Takes about 35 seconds, because it waits for a real 30-second offer timeout.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type Actor, BASE, call, sendPayment, sign, type Spot, track, until } from './lib.js';

type Offer = { offer_id: string; order_id: string; expires_at: string };
type Order = { id: string; total: number; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number };

// A random spot, so riders and orders from other runs are out of range.
const near: Spot = { lat: Math.random() * 100 - 50, lng: Math.random() * 300 - 150 };

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const result = await fn();
  console.log(`ok  ${name} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  return result;
}

await step('health and docs', async () => {
  assert.deepEqual((await call('GET', '/health')).body.checks, { postgres: true, redis: true });
  assert.match((await call('GET', '/openapi.json')).body.openapi, /^3\.0/);
  assert.equal((await fetch(`${BASE}/docs/`)).status, 200);
});

const actors = await step('test actors', async () => {
  const res = await call('POST', '/api/eval/actors', {
    body: { riders: 2, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(res.status, 201);
  return res.body as { riders: [Actor, Actor]; restaurants: [Actor]; customers: [Actor] };
});
const { riders } = actors;
const [restaurant] = actors.restaurants;
const [customer] = actors.customers;

const order = await step('20 parallel orders with one Idempotency-Key create one order', async () => {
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
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  const created = results[0]!.body as Order;
  assert.equal(created.total, 160);
  return created;
});

async function move(status: string, actor: Actor, expected: number, code?: string): Promise<void> {
  const res = await call('POST', `/api/orders/${order.id}/status`, { token: actor.token, body: { status } });
  assert.equal(res.status, expected, `${status}: ${JSON.stringify(res.body)}`);
  if (code) assert.equal(res.body.error.code, code);
  else assert.equal(res.body.status, status);
}
async function offersOf(rider: Actor): Promise<Offer[]> {
  const res = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  assert.equal(res.status, 200);
  return (res.body.offers as Offer[]).filter((o) => o.order_id === order.id);
}
const ping = (rider: Actor, spot: Spot) =>
  call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: spot });
const accept = (rider: Actor, offer: Offer) =>
  call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });

await step('illegal and unpaid moves are rejected', async () => {
  await move('DELIVERED', restaurant, 409, 'INVALID_STATE_TRANSITION');
  await move('ACCEPTED', restaurant, 409, 'PAYMENT_REQUIRED');
});

await step('payment webhook: forged, expired, valid, repeated', async () => {
  const eventId = `evt_${randomUUID()}`;
  const forged = await sendPayment(order, { eventId, signature: (raw) => sign(raw, { secret: 'wrong' }) });
  assert.deepEqual([forged.status, forged.body.error.code], [401, 'INVALID_SIGNATURE']);
  const hourAgo = Math.floor(Date.now() / 1000) - 3600;
  const old = await sendPayment(order, { eventId, signature: (raw) => sign(raw, { at: hourAgo }) });
  assert.deepEqual([old.status, old.body.error.code], [401, 'REPLAY_TIMESTAMP_EXPIRED']);
  const paid = await sendPayment(order, { eventId });
  assert.deepEqual([paid.status, paid.body.order_status], [200, 'ACCEPTED']);
  const repeated = await sendPayment(order, { eventId });
  assert.deepEqual([repeated.status, repeated.body.status], [200, 'ignored_duplicate']);
});

const stream = await track(order.id, customer.token);
assert.equal(stream.contentType, 'text/event-stream');

const { first, second, missed } = await step('READY sends an offer to one rider', async () => {
  await move('READY', restaurant, 200);
  let found: { first: Actor; second: Actor; missed: Offer } | undefined;
  await until(
    'the first offer',
    async () => {
      const [a, b] = await Promise.all([offersOf(riders[0]), offersOf(riders[1])]);
      assert.ok(a.length + b.length <= 1, 'two riders hold an offer');
      if (a[0]) found = { first: riders[0], second: riders[1], missed: a[0] };
      if (b[0]) found = { first: riders[1], second: riders[0], missed: b[0] };
      return found !== undefined;
    },
    5_000,
  );
  return found!;
});

await step('an ignored offer times out and moves to the next rider', async () => {
  let offer: Offer | undefined;
  await until(
    'the second offer',
    async () => {
      await Promise.all(riders.map((r) => ping(r, near)));
      [offer] = await offersOf(second);
      return offer !== undefined;
    },
    40_000,
  );
  const waited = Date.now() - Date.parse(missed.expires_at);
  assert.ok(waited > -500, `moved on ${-waited} ms early`);
  const late = await accept(first, missed);
  assert.deepEqual([late.status, late.body.error.code], [409, 'OFFER_EXPIRED']);
  const accepts = await Promise.all(Array.from({ length: 5 }, () => accept(second, offer!)));
  assert.deepEqual(accepts.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
});

await step('support answers from the order', async () => {
  const { status, body } = await call('POST', '/api/support/ask', {
    token: customer.token,
    body: { order_id: order.id, question: 'Why is my order late?' },
  });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.grounded_status, 'READY');
  console.log(`    ${body.delay_classification.category}: ${body.answer}`);
});

await step('pickup, live location and delivery', async () => {
  await move('PICKED_UP', first, 403, 'FORBIDDEN');
  await move('PICKED_UP', second, 200);
  await move('CANCELLED', customer, 409, 'INVALID_TRANSITION');
  for (const share of [0.3, 0.6, 0.9]) {
    const at = (from: number, to: number) => from + (to - from) * share;
    await ping(second, { lat: at(order.pickup_lat, order.dropoff_lat), lng: at(order.pickup_lng, order.dropoff_lng) });
  }
  await move('DELIVERED', second, 200);
  await stream.done;
  const etas = stream.events
    .filter((e) => e.type === 'location' && e.status === 'PICKED_UP')
    .map((e) => e.eta_seconds ?? Infinity);
  assert.equal(etas.length, 3);
  assert.ok(etas[0]! > etas[1]! && etas[1]! > etas[2]!, `ETA did not shrink: ${etas}`);
  assert.equal(stream.events[0]?.type, 'snapshot');
  assert.ok(stream.events.some((e) => e.type === 'rider_assigned'));
  assert.equal(stream.events.at(-1)?.status, 'DELIVERED');
});

console.log('Smoke test passed');
