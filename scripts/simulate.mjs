// Load simulation against a running server.
// Usage: npm run simulate [-- --orders 300 --riders 100 --seconds 120]
// Riders move, ping, sometimes ignore offers, accept the rest twice at once, and deliver.
import { parseArgs } from 'node:util';
import { call, sendPayment, sleep } from './lib.mjs';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '300' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '120' },
    ignore: { type: 'string', default: '0.05' },
  },
});
const ORDERS = Number(values.orders);
const RIDERS = Number(values.riders);
const WINDOW_MS = Number(values.seconds) * 1000;
const IGNORE_SHARE = Number(values.ignore);
const CAPACITY = 2;
const PING_MS = 5_000;
const POLL_MS = 1_000;
const DRAIN_MS = 120_000;

const near = { lat: Math.random() * 100 - 50, lng: Math.random() * 300 - 150 };
const jitter = (scale) => (Math.random() - 0.5) * scale;
const problems = [];
const accepted = new Map(); // order id -> rider ids that got a 200
const readyAt = new Map();
const assignSeconds = [];
let delivered = 0;
let conflicts = 0;
let ignored = 0;

async function api(...args) {
  const res = await call(...args);
  if (res.status >= 500 || res.status === 429) problems.push(`${args[0]} ${args[1]} returned ${res.status}`);
  return res;
}
async function must(expected, ...args) {
  const res = await api(...args);
  if (res.status !== expected) throw new Error(`${args[0]} ${args[1]}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const actors = await must(201, 'POST', '/api/eval/actors', {
  body: { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: CAPACITY },
});

let running = true;
const finished = () => delivered >= ORDERS;

async function runRider(rider) {
  const position = { lat: near.lat + jitter(0.02), lng: near.lng + jitter(0.02) };
  const carrying = new Set();
  const jobs = [];
  let nextPing = Math.random() * PING_MS + Date.now();
  const seen = new Set();

  const deliver = async (orderId) => {
    await sleep(2_000 + Math.random() * 6_000);
    await must(200, 'POST', `/api/orders/${orderId}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
    await sleep(2_000 + Math.random() * 8_000);
    // Released before the request, because the server frees the place before it answers.
    carrying.delete(orderId);
    await must(200, 'POST', `/api/orders/${orderId}/status`, { token: rider.token, body: { status: 'DELIVERED' } });
    delivered++;
  };

  while (running) {
    if (Date.now() >= nextPing) {
      nextPing = Date.now() + PING_MS;
      position.lat += jitter(0.002);
      position.lng += jitter(0.002);
      await must(200, 'POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: position });
    }
    const { offers } = await must(200, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const { offer_id, order_id } of offers.filter((o) => !seen.has(o.offer_id))) {
      seen.add(offer_id);
      if (Math.random() < IGNORE_SHARE) {
        ignored++;
        continue;
      }
      const path = `/api/riders/${rider.id}/offers/${offer_id}/accept`;
      const results = await Promise.all([1, 2].map(() => api('POST', path, { token: rider.token })));
      const wins = results.filter((r) => r.status === 200).length;
      conflicts += results.filter((r) => r.status === 409).length;
      if (wins > 1) problems.push(`offer ${offer_id} was accepted ${wins} times`);
      if (wins === 0) continue;
      accepted.set(order_id, [...(accepted.get(order_id) ?? []), rider.id]);
      if (readyAt.has(order_id)) assignSeconds.push((Date.now() - readyAt.get(order_id)) / 1000);
      carrying.add(order_id);
      if (carrying.size > CAPACITY) problems.push(`rider ${rider.id} carries ${carrying.size} orders`);
      jobs.push(deliver(order_id).catch((err) => problems.push(err.message)));
    }
    await sleep(POLL_MS);
  }
  await Promise.all(jobs);
}

async function runOrder(index) {
  await sleep((index / ORDERS) * WINDOW_MS);
  const customer = actors.customers[index % actors.customers.length];
  const restaurant = actors.restaurants[index % actors.restaurants.length];
  const order = await must(201, 'POST', '/api/orders', {
    token: customer.token,
    headers: { 'Idempotency-Key': `sim-${near.lat}-${index}` },
    body: {
      restaurant_id: restaurant.id,
      total: 100 + index,
      dropoff: { lat: near.lat + jitter(0.06), lng: near.lng + jitter(0.06) },
    },
  });
  const paid = await sendPayment(order);
  if (paid.status !== 200) throw new Error(`payment: ${paid.status} ${JSON.stringify(paid.body)}`);
  readyAt.set(order.id, Date.now());
  await must(200, 'POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  return { id: order.id, token: customer.token };
}

const startedAt = Date.now();
const progress = setInterval(
  () => console.log(`${Math.round((Date.now() - startedAt) / 1000)}s  ready ${readyAt.size}  accepted ${accepted.size}  delivered ${delivered}`),
  15_000,
);
const riderLoops = actors.riders.map((r) => runRider(r).catch((err) => problems.push(`rider stopped: ${err.message}`)));
const results = await Promise.allSettled(Array.from({ length: ORDERS }, (_, i) => runOrder(i)));
for (const r of results) if (r.status === 'rejected') problems.push(r.reason.message);

const deadline = Date.now() + DRAIN_MS;
while (!finished() && Date.now() < deadline) await sleep(500);
running = false;
await Promise.all(riderLoops);
clearInterval(progress);

// Compare what riders were told with what the server stored.
for (const { value } of results.filter((r) => r.status === 'fulfilled')) {
  const order = await must(200, 'GET', `/api/orders/${value.id}`, { token: value.token });
  const winners = accepted.get(value.id) ?? [];
  if (winners.length > 1) problems.push(`order ${value.id} was given to ${winners.length} riders`);
  if (order.status !== 'DELIVERED') problems.push(`order ${value.id} ended as ${order.status}`);
  else if (order.rider_id !== winners[0]) problems.push(`order ${value.id} has the wrong rider`);
}

assignSeconds.sort((a, b) => a - b);
const percentile = (p) => assignSeconds[Math.min(assignSeconds.length - 1, Math.floor(assignSeconds.length * p))]?.toFixed(1);
console.log(`
Orders delivered        ${delivered} of ${ORDERS} in ${Math.round((Date.now() - startedAt) / 1000)}s, by ${RIDERS} riders
Double assignments      ${[...accepted.values()].filter((r) => r.length > 1).length}
Offers ignored          ${ignored} (each waits for the timeout, then moves on)
Repeated accepts denied ${conflicts}
READY to accepted       median ${percentile(0.5)}s, p95 ${percentile(0.95)}s, max ${percentile(1)}s`);
if (problems.length > 0) {
  console.error(`\n${problems.length} problems:\n${[...new Set(problems)].slice(0, 20).join('\n')}`);
  process.exit(1);
}
console.log('No problems found');
