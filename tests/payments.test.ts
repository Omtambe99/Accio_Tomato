import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/config/db.js';
import { type Actor, app, createActors, get, paymentEvent, post, sendWebhook, setStatus, signWebhook } from './helpers.js';

let customer: Actor, restaurant: Actor;
beforeAll(async () => {
  const actors = await createActors();
  customer = actors.customers[0]!;
  restaurant = actors.restaurants[0]!;
});

const place = async (): Promise<string> =>
  (await post('/api/orders', customer, { restaurant_id: restaurant.id, total: 249.99 }).expect(201)).body.id;
const read = async (id: string) => (await get(`/api/orders/${id}`, customer).expect(200)).body;
const recorded = async (eventId: string) =>
  (await pool.query('SELECT 1 FROM processed_webhooks WHERE event_id = $1', [eventId])).rowCount;

describe('payment webhook', () => {
  it('pays and accepts the order, and the restaurant may still accept it', async () => {
    const id = await place();
    const res = await sendWebhook(paymentEvent(id, 249.99)).expect(200);
    expect(res.body).toEqual({ status: 'processed', order_id: id, order_status: 'ACCEPTED', payment_status: 'PAID' });
    const order = await read(id);
    expect(order).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID', accepted_at: expect.any(String) });
    expect(order.status_history.at(-1)).toMatchObject({ from: 'PLACED', to: 'ACCEPTED', by_role: 'system' });
    await setStatus(id, 'ACCEPTED', restaurant).expect(200);
  });

  it('applies an event once, also when copies arrive in parallel', async () => {
    const id = await place();
    const event = paymentEvent(id, 249.99);
    const results = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(event)));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(results.filter((r) => r.body.status === 'processed')).toHaveLength(1);
    const again = await sendWebhook(event).expect(200);
    expect(again.body).toEqual({ status: 'ignored_duplicate', idempotent: true });
    expect((await read(id)).status_history).toHaveLength(2);
  });

  it('rejects forged, altered and malformed signatures', async () => {
    const id = await place();
    const event = paymentEvent(id, 249.99);
    const body = JSON.stringify(event);
    const good = signWebhook(body);
    for (const signature of [
      signWebhook(body, { secret: 'wrong' }),
      signWebhook(`${body} `),
      good.replace(/t=\d+/, `t=${Math.floor(Date.now() / 1000) - 1}`),
      good.slice(0, -2),
      good.split(',')[0]!,
      'nonsense',
    ]) {
      expect((await sendWebhook(event, signature).expect(401)).body.error.code).toBe('INVALID_SIGNATURE');
    }
    const missing = await request(app).post('/api/payments/webhook').send(event).expect(401);
    expect(missing.body.error.code).toBe('INVALID_SIGNATURE');
    expect((await read(id)).payment_status).toBe('PENDING');
    expect(await recorded(event.id)).toBe(0);
  });

  it('rejects a correct signature from outside the time window', async () => {
    const event = paymentEvent(await place(), 249.99);
    for (const offset of [-301, 330]) {
      const signature = signWebhook(JSON.stringify(event), { at: Date.now() / 1000 + offset });
      expect((await sendWebhook(event, signature).expect(401)).body.error.code).toBe('REPLAY_TIMESTAMP_EXPIRED');
    }
  });

  it('signs the exact bytes, not the parsed JSON', async () => {
    const id = await place();
    const raw = `{ "type":"payment.succeeded",\n "id":"evt_${randomUUID()}", "data":{"amount":249.990,"order_id":"${id}"} }`;
    await request(app).post('/api/payments/webhook').set('X-Signature', signWebhook(raw)).type('json').send(raw).expect(200);
  });

  it('does not record an event it rejects', async () => {
    const id = await place();
    const wrong = paymentEvent(id, 1);
    expect((await sendWebhook(wrong).expect(422)).body.error.code).toBe('AMOUNT_MISMATCH');
    expect(await recorded(wrong.id)).toBe(0);
    await sendWebhook(paymentEvent(randomUUID(), 1)).expect(404);
    await sendWebhook({ id: 'evt', type: 'payment.succeeded', data: {} }).expect(400);
    expect((await read(id)).payment_status).toBe('PENDING');
  });

  it('handles failures, late failures, cancelled orders and unknown events', async () => {
    const id = await place();
    await sendWebhook(paymentEvent(id, 249.99, { type: 'payment.failed' })).expect(200);
    expect(await read(id)).toMatchObject({ status: 'PLACED', payment_status: 'FAILED' });
    await sendWebhook(paymentEvent(id, 249.99)).expect(200);
    await sendWebhook(paymentEvent(id, 249.99, { type: 'payment.failed' })).expect(200);
    expect(await read(id)).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });

    const cancelled = await place();
    await setStatus(cancelled, 'CANCELLED', customer).expect(200);
    await sendWebhook(paymentEvent(cancelled, 249.99)).expect(200);
    expect(await read(cancelled)).toMatchObject({ status: 'CANCELLED', payment_status: 'PAID' });

    const other = await sendWebhook({ id: `evt_${randomUUID()}`, type: 'customer.created' }).expect(200);
    expect(other.body).toEqual({ status: 'ignored_event_type' });
  });
});
