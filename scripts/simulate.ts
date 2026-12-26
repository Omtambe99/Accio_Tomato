// Load simulation against a running server, local or deployed (set BASE_URL).
// Usage: npm run simulate [-- --orders 300 --riders 100 --seconds 120 --lat 12.97 --lng 77.59]
//
// Riders move, ping, race to accept, sometimes ignore an offer and try it too late, and deliver.
// Afterwards the results are checked in Postgres when DATABASE_URL is the server's database.
import { parseArgs } from 'node:util';
import pg from 'pg';
import { type Actor, call, type Reply, sendPayment, sleep, track } from './lib.js';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '300' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '120' },
    ignore: { type: 'string', default: '0.05' },
    // A random city by default, so riders left over from an earlier run are out of range.
    lat: { type: 'string', default: String(Math.random() * 100 - 50) },
    lng: { type: 'string', default: String(Math.random() * 300 - 150) },
  },
});
const ORDERS = Number(values.orders);
const WINDOW_MS = Number(values.seconds) * 1000;
const IGNORE_SHARE = Number(values.ignore);
const near = { lat: Number(values.lat), lng: Number(values.lng) };
const CAPACITY = 2;
const POLL_MS = 1_000;
const DRAIN_MS = 120_000;
const SSE_SAMPLES = 10;
const RUN = `sim-${Date.now()}`;

type Offer = { offer_id: string; order_id: string; expires_at: string };

const jitter = (scale: number) => (Math.random() - 0.5) * scale;
const problems: string[] = [];
const winners = new Map<string, string[]>(); // order id -> riders who got a 200
const readyAt = new Map<string, number>();
const assignSeconds: number[] = [];
const requestMs: number[] = [];
const totals = { delivered: 0, ignored: 0, lateDenied: 0, duplicateDenied: 0, strangerDenied: 0 };

async function api(...args: Parameters<typeof call>): Promise<Reply> {
  const startedAt = performance.now();
  const res = await call(...args);
  requestMs.push(performance.now() - startedAt);
  if (res.status >= 500 || res.status === 429) problems.push(`${args[0]} ${args[1]} returned ${res.status}`);
  return res;
}
async function must(expected: number[], ...args: Parameters<typeof call>) {
  const res = await api(...args);
  if (!expected.includes(res.status)) throw new Error(`${args[0]} ${args[1]}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
const report = (err: unknown) => void problems.push(err instanceof Error ? err.message : String(err));

const actors: Record<'riders' | 'restaurants' | 'customers', Actor[]> = await must([200, 201], 'POST', '/api/eval/actors', {
  body: { riders: Number(values.riders), restaurants: 20, customers: 100, near, rider_capacity: CAPACITY },
});
let running = true;

/** How far this computer's clock is ahead of the server's. Offer deadlines use the server's. */
const clockAheadMs = await (async () => {
  const rider = actors.riders[0]!;
  const sentAt = Date.now();
  const { updated_at } = await must([200], 'POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: near });
  return (sentAt + Date.now()) / 2 - Date.parse(updated_at);
})();
if (Math.abs(clockAheadMs) > 1_000) console.log(`This computer's clock is off by ${Math.round(clockAheadMs)} ms; allowing for it`);

const accept = (rider: Actor, offerId: string) =>
  api('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token });
const setStatus = (orderId: string, status: string, actor: Actor) =>
  must([200], 'POST', `/api/orders/${orderId}/status`, { token: actor.token, body: { status } });

async function runRider(rider: Actor): Promise<void> {
  const position = { lat: near.lat + jitter(0.02), lng: near.lng + jitter(0.02) };
  const carrying = new Set<string>();
  const seen = new Set<string>();
  const jobs: Promise<void>[] = [];
  let nextPing = Date.now() + Math.random() * 5_000;

  const deliver = async (orderId: string) => {
    await sleep(2_000 + Math.random() * 6_000);
    await setStatus(orderId, 'PICKED_UP', rider);
    await sleep(2_000 + Math.random() * 8_000);
    carrying.delete(orderId); // before the request: the server frees the place before it answers
    await setStatus(orderId, 'DELIVERED', rider);
    totals.delivered++;
  };

  /** Lets the offer run out, then tries to take it anyway. */
  const acceptTooLate = async (offer: Offer) => {
    totals.ignored++;
    await sleep(Math.max(0, Date.parse(offer.expires_at) + clockAheadMs - Date.now()) + 200 + Math.random() * 1_000);
    const res = await accept(rider, offer.offer_id);
    if (res.status === 409) totals.lateDenied++;
    else problems.push(`a late accept returned ${res.status}`);
  };

  const race = async (offer: Offer) => {
    const stranger = actors.riders[Math.floor(Math.random() * actors.riders.length)]!;
    const [mine, twin, theirs] = await Promise.all([
      accept(rider, offer.offer_id),
      accept(rider, offer.offer_id),
      stranger === rider ? null : accept(stranger, offer.offer_id),
    ]);
    if (theirs?.status === 200) problems.push(`offer ${offer.offer_id} was accepted by another rider`);
    else if (theirs) totals.strangerDenied++;
    const wins = [mine, twin].filter((r) => r.status === 200).length;
    totals.duplicateDenied += [mine, twin].filter((r) => r.status === 409).length;
    if (wins > 1) problems.push(`offer ${offer.offer_id} was accepted ${wins} times`);
    if (wins === 0) return;
    winners.set(offer.order_id, [...(winners.get(offer.order_id) ?? []), rider.id]);
    assignSeconds.push((Date.now() - (readyAt.get(offer.order_id) ?? Date.now())) / 1000);
    carrying.add(offer.order_id);
    if (carrying.size > CAPACITY) problems.push(`rider ${rider.id} carries ${carrying.size} orders`);
    jobs.push(deliver(offer.order_id).catch(report));
  };

  while (running) {
    if (Date.now() >= nextPing) {
      nextPing = Date.now() + 2_000 + Math.random() * 3_000;
      position.lat += jitter(0.002);
      position.lng += jitter(0.002);
      await must([200], 'POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: position });
    }
    const { offers } = (await must([200], 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token })) as {
      offers: Offer[];
    };
    for (const offer of offers) {
      if (seen.has(offer.offer_id)) continue;
      seen.add(offer.offer_id);
      if (Math.random() < IGNORE_SHARE) jobs.push(acceptTooLate(offer).catch(report));
      else await race(offer);
    }
    await sleep(POLL_MS);
  }
  await Promise.all(jobs);
}

const streams: Awaited<ReturnType<typeof track>>[] = [];

async function runOrder(index: number): Promise<{ id: string; token: string }> {
  await sleep((index / ORDERS) * WINDOW_MS);
  const customer = actors.customers[index % actors.customers.length]!;
  const restaurant = actors.restaurants[index % actors.restaurants.length]!;
  const place = () =>
    must([200, 201], 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `${RUN}-${index}` },
      body: {
        restaurant_id: restaurant.id,
        total: 100 + index,
        dropoff: { lat: near.lat + jitter(0.06), lng: near.lng + jitter(0.06) },
      },
    });
  const [order, copy] = await Promise.all([place(), place()]);
  if (order.id !== copy.id) problems.push(`Idempotency-Key ${RUN}-${index} created two orders`);
  if (index % Math.ceil(ORDERS / SSE_SAMPLES) === 0) streams.push(await track(order.id, customer.token));

  const paid = await sendPayment(order);
  if (paid.status !== 200) throw new Error(`payment: ${paid.status} ${JSON.stringify(paid.body)}`);
  readyAt.set(order.id, Date.now());
  await setStatus(order.id, 'READY', restaurant);
  return { id: order.id, token: customer.token };
}

const startedAt = Date.now();
const elapsed = () => (Date.now() - startedAt) / 1000;
const progress = setInterval(
  () => console.log(`${elapsed().toFixed(0)}s  ready ${readyAt.size}  accepted ${winners.size}  delivered ${totals.delivered}`),
  15_000,
);
const riderLoops = actors.riders.map((r) => runRider(r).catch(report));
const settled = await Promise.allSettled(Array.from({ length: ORDERS }, (_, i) => runOrder(i)));
const orders = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : (report(r.reason), [])));

const deadline = Date.now() + DRAIN_MS;
while (totals.delivered < orders.length && Date.now() < deadline) await sleep(500);
const duration = elapsed();
running = false;
await Promise.all(riderLoops);
clearInterval(progress);

// The API must agree with what the riders were told.
for (const { id, token } of orders) {
  const order = await must([200], 'GET', `/api/orders/${id}`, { token });
  const riders = winners.get(id) ?? [];
  if (riders.length > 1) problems.push(`order ${id} was given to ${riders.length} riders`);
  if (order.status !== 'DELIVERED') problems.push(`order ${id} ended as ${order.status}`);
  else if (order.rider_id !== riders[0]) problems.push(`order ${id} has the wrong rider`);
}

await Promise.race([Promise.all(streams.map((s) => s.done)), sleep(5_000)]);
const events = streams.flatMap((s) => s.events);
const liveMoves = events.filter((e) => e.type === 'location').length;
if (streams.some((s) => s.events.at(-1)?.status !== 'DELIVERED')) problems.push('a tracking stream missed the delivery');
if (streams.length > 0 && liveMoves === 0) problems.push('no live locations arrived over SSE');

/** Checks the stored result. Returns null when DATABASE_URL is not this server's database. */
async function checkDatabase() {
  if (!process.env.DATABASE_URL) return null;
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const ids = orders.map((o) => o.id);
  const count = async (sql: string, params: unknown[] = [ids]) =>
    Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM (${sql}) AS q`, params)).rows[0]!.n);
  await db.connect();
  try {
    if ((await count('SELECT 1 FROM orders WHERE id = ANY($1)')) !== ids.length) return null;
    return {
      doubleAssigned: await count(
        `SELECT 1 FROM dispatch_offers WHERE order_id = ANY($1) AND status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
      ),
      // At the moment of each assignment, how many orders did that rider hold?
      overCapacity: await count(
        `SELECT 1 FROM orders a JOIN users u ON u.id = a.rider_id
         JOIN orders b ON b.rider_id = a.rider_id AND b.assigned_at <= a.assigned_at
           AND COALESCE(b.delivered_at, b.cancelled_at, 'infinity') > a.assigned_at
         WHERE a.id = ANY($1) GROUP BY a.id, u.capacity HAVING count(*) > u.capacity`,
      ),
      duplicateKeys: await count(
        `SELECT 1 FROM orders WHERE idempotency_key LIKE $1 GROUP BY split_part(idempotency_key, ':', 2) HAVING count(*) > 1`,
        [`%:${RUN}-%`],
      ),
      extraOrders: (await count('SELECT 1 FROM orders WHERE idempotency_key LIKE $1', [`%:${RUN}-%`])) - ids.length,
      batched: await count(
        `SELECT 1 FROM orders a WHERE a.id = ANY($1) AND EXISTS (
           SELECT 1 FROM orders b WHERE b.rider_id = a.rider_id AND b.id <> a.id
             AND b.assigned_at < a.delivered_at AND b.delivered_at > a.assigned_at)`,
      ),
      surged: await count('SELECT 1 FROM orders WHERE id = ANY($1) AND surge_multiplier > 1'),
    };
  } finally {
    await db.end();
  }
}
const stored = await checkDatabase().catch((err: unknown) => (report(err), null));
if (stored) {
  const { doubleAssigned, overCapacity, duplicateKeys, extraOrders } = stored;
  if (doubleAssigned || overCapacity || duplicateKeys || extraOrders) problems.push(`Postgres check failed: ${JSON.stringify(stored)}`);
}

function summary(list: number[], unit: string, digits: number): string {
  const sorted = [...list].sort((a, b) => a - b);
  const at = (p: number) => (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0).toFixed(digits);
  return `p50 ${at(0.5)}${unit}, p95 ${at(0.95)}${unit}, max ${at(1)}${unit}`;
}
const inPostgres = (n: number | undefined) => (n === undefined ? 'not checked (DATABASE_URL is another database)' : n);
console.log(`
Orders delivered         ${totals.delivered} of ${ORDERS} in ${duration.toFixed(0)}s, by ${actors.riders.length} riders
Orders assigned          ${winners.size} (${((100 * winners.size) / ORDERS).toFixed(1)}%)
Requests                 ${requestMs.length} (${(requestMs.length / duration).toFixed(0)} per second)
Request time             ${summary(requestMs, ' ms', 0)}
READY to accepted        ${summary(assignSeconds, ' s', 1)}
Refused accepts          ${totals.duplicateDenied} duplicate, ${totals.lateDenied} of ${totals.ignored} late, ${totals.strangerDenied} by another rider
SSE sample               ${events.length} events on ${streams.length} streams, ${liveMoves} of them live locations

In Postgres
  Double assignments     ${inPostgres(stored?.doubleAssigned)}
  Over capacity          ${inPostgres(stored?.overCapacity)}
  Duplicate orders       ${inPostgres(stored?.duplicateKeys)}
  Carried with another   ${inPostgres(stored?.batched)}
  Placed under surge     ${inPostgres(stored?.surged)}`);
if (problems.length > 0) {
  console.error(`\n${problems.length} problems:\n${[...new Set(problems)].slice(0, 20).join('\n')}`);
  process.exit(1);
}
console.log('\nNo problems found');
process.exit(0);
