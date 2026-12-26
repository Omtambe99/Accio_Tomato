import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { redis } from '../src/config/redis.js';
import type { TrackEvent } from '../src/modules/tracking/tracking.events.js';
import { attachWebSocket } from '../src/modules/tracking/tracking.ws.js';
import { type Actor, app, assignRider, createActors, orderAt, post, setStatus, until } from './helpers.js';

let server: Server;
let closeSockets: () => void;
let base: string;
let customer: Actor, stranger: Actor, restaurant: Actor, rider: Actor;

beforeAll(async () => {
  server = createServer(app);
  closeSockets = attachWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const actors = await createActors();
  [customer, stranger] = actors.customers as [Actor, Actor];
  restaurant = actors.restaurants[0]!;
  rider = actors.riders[0]!;
});
afterAll(async () => {
  closeSockets();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Opens the SSE stream and collects its events. */
async function track(orderId: string, token: string) {
  const abort = new AbortController();
  const res = await fetch(`http://${base}/api/orders/${orderId}/track?token=${token}`, { signal: abort.signal });
  const events: TrackEvent[] = [];
  const stream = { res, events, ended: false, close: () => abort.abort() };
  if (res.ok) {
    void (async () => {
      let text = '';
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        const blocks = text.split('\n\n');
        text = blocks.pop()!;
        for (const block of blocks) {
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data) events.push(JSON.parse(data));
        }
      }
      stream.ended = true;
    })().catch(() => undefined);
  }
  return stream;
}

const subscribers = async (orderId: string) => (await redis.pubsub('NUMSUB', `order:track:${orderId}`))[1];

describe('SSE tracking', () => {
  it('follows an order to delivery with a shrinking ETA', async () => {
    const id = await orderAt('READY', { customer, restaurant, rider });
    const stream = await track(id, customer.token);
    expect(stream.res.headers.get('content-type')).toBe('text/event-stream');
    await until(async () => stream.events.length === 1);
    expect(stream.events[0]).toMatchObject({ type: 'snapshot', order_id: id, status: 'READY', rider_id: null });

    await assignRider(id, rider.id);
    await setStatus(id, 'PICKED_UP', rider).expect(200);
    await until(async () => stream.events.at(-1)?.status === 'PICKED_UP');

    const { body } = await post('/api/orders', customer, { restaurant_id: restaurant.id }).expect(201);
    const goal = { lat: body.dropoff_lat, lng: body.dropoff_lng };
    const pings = [0.008, 0.004, 0.001].map((d) => ({ lat: goal.lat - d, lng: goal.lng }));
    for (const spot of pings) await post(`/api/riders/${rider.id}/location`, rider, spot).expect(200);
    const moves = await until(async () => {
      const found = stream.events.filter((e) => e.type === 'location');
      return found.length === 3 ? found : null;
    });
    expect(moves.map((e) => e.rider_location)).toEqual(pings);
    const etas = moves.map((e) => e.eta_seconds!);
    expect(etas[0]).toBeGreaterThan(etas[1]!);
    expect(etas[1]).toBeGreaterThan(etas[2]!);

    await setStatus(id, 'DELIVERED', rider).expect(200);
    await until(async () => stream.ended);
    expect(stream.events.at(-1)).toMatchObject({ type: 'status', status: 'DELIVERED', eta_seconds: 0 });
  });

  it('shares one subscription and drops it with the last viewer', async () => {
    const id = await orderAt('ACCEPTED', { customer, restaurant, rider });
    const [a, b] = await Promise.all([track(id, customer.token), track(id, restaurant.token)]);
    await until(async () => a.events.length + b.events.length === 2);
    expect(await subscribers(id)).toBe(1);
    a.close();
    await setStatus(id, 'READY', restaurant).expect(200);
    await until(async () => b.events.at(-1)?.status === 'READY');
    b.close();
    await until(async () => (await subscribers(id)) === 0);
  });

  it('sends a finished order once and closes', async () => {
    const stream = await track(await orderAt('CANCELLED', { customer, restaurant, rider }), customer.token);
    await until(async () => stream.ended);
    expect(stream.events).toHaveLength(1);
    expect(stream.events[0]).toMatchObject({ type: 'snapshot', status: 'CANCELLED', eta_seconds: null });
  });

  it('is limited to the people involved', async () => {
    const id = await orderAt('PLACED', { customer, restaurant, rider });
    expect((await track(id, stranger.token)).res.status).toBe(403);
    expect((await track(id, 'nonsense')).res.status).toBe(401);
    expect(await subscribers(id)).toBe(0);
  });
});

describe('WebSocket tracking', () => {
  it('sends the same events, and errors for orders of others', async () => {
    const id = await orderAt('PLACED', { customer, restaurant, rider });
    const socket = new WebSocket(`ws://${base}/ws?token=${customer.token}`);
    const messages: (TrackEvent & { error?: { code: string } })[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    await new Promise((resolve) => socket.on('open', resolve));
    socket.send(JSON.stringify({ action: 'subscribe', order_id: id }));
    await until(async () => messages.some((m) => m.type === 'snapshot'));
    await setStatus(id, 'CANCELLED', customer).expect(200);
    await until(async () => messages.at(-1)?.status === 'CANCELLED');
    await until(async () => (await subscribers(id)) === 0);
    socket.send('not json');
    await until(async () => messages.at(-1)?.error?.code === 'VALIDATION_ERROR');
    socket.close();

    const other = new WebSocket(`ws://${base}/ws?token=${stranger.token}&order_id=${id}`);
    const reply = await new Promise((resolve) => other.on('message', (d) => resolve(JSON.parse(String(d)))));
    expect(reply).toMatchObject({ type: 'error', error: { code: 'FORBIDDEN' } });
    other.close();
  });

  it('needs a token', async () => {
    const socket = new WebSocket(`ws://${base}/ws`);
    const error = await new Promise<Error>((resolve) => socket.on('error', resolve));
    expect(error.message).toContain('401');
  });
});
