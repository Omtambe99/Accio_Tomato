// Sudden-spike test: everything arrives at once instead of over two minutes.
// Usage: npm run spike [-- --orders 1000 --riders 500 --tracks 300 --concurrency 500]
// Use it on a local server. It would burn through the free limits of a small hosted Redis.
import { parseArgs } from 'node:util';
import { type Actor, call, refused, sendPayment, sleep, track } from './lib.js';

const { values } = parseArgs({
  options: {
    orders: { type: 'string', default: '1000' },
    riders: { type: 'string', default: '500' },
    tracks: { type: 'string', default: '300' },
    concurrency: { type: 'string', default: '500' },
  },
});
const ORDERS = Number(values.orders);
const RIDERS = Number(values.riders);
const CONCURRENCY = Number(values.concurrency);
const near = { lat: Math.random() * 100 - 50, lng: Math.random() * 300 - 150 };

const statuses = new Map<string, number>();
const count = (key: string) => statuses.set(key, (statuses.get(key) ?? 0) + 1);

async function timed(name: string, times: number[], run: () => Promise<{ status: number }>): Promise<boolean> {
  const startedAt = performance.now();
  try {
    const { status } = await run();
    times.push(performance.now() - startedAt);
    count(`${name} ${status}`);
    return status < 300;
  } catch (err) {
    count(`${name} failed: ${err instanceof Error ? (err.cause as { code?: string })?.code ?? err.message : 'unknown'}`);
    return false;
  }
}

/** Runs `job` for every item, at most `CONCURRENCY` at a time. */
async function burst<T>(items: T[], job: (item: T, index: number) => Promise<unknown>): Promise<number> {
  const startedAt = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await job(items[index]!, index);
      }
    }),
  );
  return (performance.now() - startedAt) / 1000;
}

function line(name: string, times: number[], seconds: number): void {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (p: number) => (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0).toFixed(0);
  console.log(
    `${name.padEnd(22)} ${String(times.length).padStart(6)} in ${seconds.toFixed(1).padStart(5)}s  ` +
      `${(times.length / seconds).toFixed(0).padStart(5)}/s  p50 ${at(0.5)} ms  p95 ${at(0.95)} ms  max ${at(1)} ms`,
  );
}

const setup = await call('POST', '/api/eval/actors', {
  body: { riders: RIDERS, restaurants: 50, customers: 200, near, rider_capacity: 2 },
});
const { riders, restaurants, customers } = setup.body as Record<'riders' | 'restaurants' | 'customers', Actor[]>;

const orders: { id: string; total: number; customer: Actor; restaurant: Actor }[] = [];
const createTimes: number[] = [];
line('Create orders', createTimes, await burst(Array.from({ length: ORDERS }), async (_, i) => {
  const customer = customers[i % customers.length]!;
  const restaurant = restaurants[i % restaurants.length]!;
  await timed('create', createTimes, async () => {
    const res = await call('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `spike-${near.lat}-${i}` },
      body: { restaurant_id: restaurant.id, total: 100 },
    });
    if (res.status < 300) orders.push({ ...res.body, customer, restaurant });
    return res;
  });
}));

const payTimes: number[] = [];
line('Payment webhooks', payTimes, await burst(orders, (o) => timed('pay', payTimes, () => sendPayment(o))));

const streams = await Promise.allSettled(orders.slice(0, Number(values.tracks)).map((o) => track(o.id, o.customer.token)));
console.log(`Tracking streams       ${streams.filter((s) => s.status === 'fulfilled').length} of ${streams.length} open`);

const readyTimes: number[] = [];
const readyStartedAt = Date.now();
const ready = burst(orders, (o) =>
  timed('ready', readyTimes, () =>
    call('POST', `/api/orders/${o.id}/status`, { token: o.restaurant.token, body: { status: 'READY' } }),
  ),
);

const pingTimes: number[] = [];
const acceptTimes: number[] = [];
const accepted = new Map<string, number>();
const target = Math.min(orders.length, RIDERS * 2); // riders carry two each
const deadline = Date.now() + 90_000;
let halfAt = 0;
let allAt = 0;
const loops = riders.map(async (rider, i) => {
  await sleep((i / RIDERS) * 1_000);
  while (accepted.size < target && Date.now() < deadline) {
    await timed('ping', pingTimes, () =>
      call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: near }),
    );
    const res = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token }).catch(() => null);
    count(`offers ${res?.status ?? 'failed'}`);
    for (const offer of (res?.body.offers ?? []) as { offer_id: string; order_id: string }[]) {
      const won = await timed('accept', acceptTimes, () =>
        call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token }),
      );
      if (won) accepted.set(offer.order_id, (accepted.get(offer.order_id) ?? 0) + 1);
      if (!halfAt && accepted.size >= target / 2) halfAt = Date.now();
      if (!allAt && accepted.size >= target) allAt = Date.now();
    }
    await sleep(1_000);
  }
});
line('Mark READY', readyTimes, await ready);
await Promise.all(loops);
const total = (Date.now() - readyStartedAt) / 1000;
line('Pings', pingTimes, total);
line('Accepts', acceptTimes, total);

const since = (at: number) => (at ? `${((at - readyStartedAt) / 1000).toFixed(1)}s` : 'not reached');
const doubles = [...accepted.values()].filter((n) => n > 1).length;
console.log(`Orders assigned        ${accepted.size} of ${target}; half after ${since(halfAt)}, all after ${since(allAt)}`);
console.log(`Double assignments     ${doubles}`);
console.log(`Refused connections    ${refused.count} (each tried again)`);
console.log(`Responses              ${[...statuses].map(([k, n]) => `${k}: ${n}`).join(', ')}`);
process.exit(doubles > 0 || accepted.size < target || [...statuses.keys()].some((k) => / 5\d\d| failed/.test(k)) ? 1 : 0);
