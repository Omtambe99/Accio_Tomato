import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { classifyDelay, type DelayInput } from '../src/modules/support/delay.js';
import { gemini, type Generate } from '../src/modules/support/support.gemini.js';
import { groq } from '../src/modules/support/support.groq.js';
import { answerWithModel } from '../src/modules/support/support.model.js';
import { createToolbox } from '../src/modules/support/support.tools.js';
import { type Actor, assignRider, createActors, orderAt, post } from './helpers.js';

let customer: Actor, stranger: Actor, restaurant: Actor, rider: Actor;
beforeAll(async () => {
  const actors = await createActors();
  [customer, stranger] = actors.customers as [Actor, Actor];
  restaurant = actors.restaurants[0]!;
  rider = actors.riders[0]!;
});

/** A new customer, because this suite runs with a limit of 5 questions a minute. */
const fresh = async () => ({ customer: (await createActors()).customers[0]!, restaurant, rider });
const ask = (actor: Actor, body: object) => post('/api/support/ask', actor, body);

describe('POST /api/support/ask', () => {
  it('answers from the real order', async () => {
    const p = await fresh();
    const id = await orderAt('PICKED_UP', p);
    const { body } = await ask(p.customer, { order_id: id, question: 'where is my order?' }).expect(200);
    expect(body).toEqual({
      order_id: id,
      answer: expect.stringContaining('PICKED_UP'),
      grounded_status: 'PICKED_UP',
      eta_seconds: expect.any(Number),
      delay_classification: { category: 'ON_TIME', is_delayed: false, reason: expect.any(String) },
      tools_used: ['get_order_snapshot', 'get_rider_tracking', 'get_dispatch_telemetry', 'classify_delay_reason'],
    });
    for (const alias of [{ orderId: id, message: 'hi' }, { order_id: id, query: 'hi' }, { question: 'latest?' }]) {
      expect((await ask(p.customer, alias).expect(200)).body.order_id).toBe(id);
    }
  });

  it('explains why an order is late', async () => {
    const p = await fresh();
    const id = await orderAt('READY', p);
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at, responded_at)
       VALUES ($1, $2, 'EXPIRED', now(), now())`, [id, rider.id]);
    const late = await ask(p.customer, { order_id: id, question: 'why is it late?' }).expect(200);
    expect(late.body.delay_classification).toMatchObject({ category: 'OFFER_TIMEOUT_CASCADE', is_delayed: true });

    await assignRider(id, rider.id);
    await redis.zadd('riders:heartbeat', Date.now() - 120_000, rider.id);
    const silent = await ask(p.customer, { order_id: id, question: 'why is it late?' }).expect(200);
    expect(silent.body.delay_classification.category).toBe('RIDER_OFFLINE');
    expect(silent.body.answer).toContain('late');
  });

  it('never invents an order or shows one that belongs to somebody else', async () => {
    const id = await orderAt('PLACED', { customer, restaurant, rider });
    const missing = await ask(customer, { order_id: randomUUID(), question: 'where is it?' }).expect(404);
    expect(missing.body.error.code).toBe('ORDER_NOT_FOUND');
    await ask(stranger, { order_id: id, question: 'where is it?' }).expect(403);
    await ask(stranger, { question: 'where is my order?' }).expect(404);
    await ask(rider, { order_id: id, question: 'where is it?' }).expect(403);
    await ask(customer, { order_id: id }).expect(400);
  });

  it('is rate limited', async () => {
    const p = await fresh();
    const id = await orderAt('PLACED', p);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await ask(p.customer, { order_id: id, question: 'x' })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('Gemini tool loop', () => {
  const calls = (...names: string[]) => ({
    functionCalls: names.map((name) => ({ name, args: { order_id: 'somebody-elses-order' } })),
    candidates: [{ content: { role: 'model', parts: [] } }],
    text: undefined,
  });
  const says = (text: string) => ({ text, functionCalls: undefined, candidates: [] });
  const script = (...replies: object[]) => {
    const generate = vi.fn<Generate>();
    for (const reply of replies) generate.mockResolvedValueOnce(reply as Awaited<ReturnType<Generate>>);
    return generate;
  };

  it('runs the requested tools on the right order and returns the answer', async () => {
    const id = await orderAt('ACCEPTED', { customer, restaurant, rider });
    const generate = script(calls('get_order_snapshot', 'drop_tables'), says('The kitchen is on it.'));
    const result = await answerWithModel(gemini(generate), id, 'where?', createToolbox(id));
    expect(result).toEqual({ answer: 'The kitchen is on it.', toolsUsed: ['get_order_snapshot'] });
    const sent = JSON.stringify(generate.mock.calls[1]![0].contents);
    expect(sent).toContain(`"order_id":"${id}"`);
    expect(sent).toContain('There is no tool named drop_tables');
  });

  it('refuses answers that are not based on the tools', async () => {
    const id = await orderAt('ACCEPTED', { customer, restaurant, rider });
    const run = (...replies: object[]) => answerWithModel(gemini(script(...replies)), id, 'where?', createToolbox(id));
    await expect(run(says('It is on the way!'))).rejects.toThrow('based on tools');
    await expect(run(calls('get_order_snapshot'), says('Status: DELIVERED'))).rejects.toThrow('never had');
    await expect(run(...Array(5).fill(calls('get_order_snapshot')))).rejects.toThrow('kept calling');
  });
});

describe('Groq tool loop', () => {
  type Sent = { tool_choice: string; messages: { role: string; tool_call_id?: string; content: string }[] };
  const reply = (message: object, status = 200) => new Response(JSON.stringify({ choices: [{ message }] }), { status });
  const askGroq = async (...replies: Response[]) => {
    const id = await orderAt('ACCEPTED', { customer, restaurant, rider });
    const sent: Sent[] = [];
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      sent.push(JSON.parse(String(init!.body)));
      return replies.shift()!;
    });
    return { id, sent, answer: answerWithModel(groq(send), id, 'where?', createToolbox(id)) };
  };

  it('forces a tool call, returns its result and gives the answer', async () => {
    const { id, sent, answer } = await askGroq(
      reply({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_order_snapshot', arguments: '{}' } }] }),
      reply({ content: 'The kitchen is on it.' }),
    );
    expect(await answer).toEqual({ answer: 'The kitchen is on it.', toolsUsed: ['get_order_snapshot'] });
    expect(sent.map((s) => s.tool_choice)).toEqual(['required', 'auto']);
    const result = sent[1]!.messages.at(-1)!;
    expect(result).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
    expect(JSON.parse(result.content)).toMatchObject({ order_id: id, status: 'ACCEPTED' });
  });

  it('fails when Groq refuses or answers without tools', async () => {
    await expect((await askGroq(reply({}, 429))).answer).rejects.toThrow('Groq returned 429');
    await expect((await askGroq(reply({ content: 'On its way!' }))).answer).rejects.toThrow('based on tools');
  });
});

describe('delay classifier', () => {
  const now = new Date('2026-01-01T12:00:00Z');
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const classify = (order: Partial<DelayInput['order']>, rest: Partial<DelayInput> = {}) =>
    classifyDelay(
      {
        order: {
          status: 'READY', payment_status: 'PAID', rider_id: null, created_at: ago(30), accepted_at: null, ready_at: null,
          assigned_at: null, picked_up_at: null, delivered_at: null, cancelled_at: null, ...order,
        },
        missedOffers: 0, riderOnline: null, tripMinutes: 10, ...rest,
      },
      now,
    );
  const cooked = { accepted_at: ago(29) };
  const riding = { ...cooked, ready_at: ago(25), assigned_at: ago(24), rider_id: 'r', picked_up_at: ago(22) };

  it.each([
    ['PAYMENT_PENDING', true, { status: 'PLACED', payment_status: 'PENDING' }, {}],
    ['PAYMENT_PENDING', false, { status: 'PLACED', payment_status: 'PENDING', created_at: ago(1) }, {}],
    ['KITCHEN_PREP_DELAY', true, { status: 'ACCEPTED', accepted_at: ago(25) }, {}],
    ['ON_TIME', false, { status: 'ACCEPTED', accepted_at: ago(5) }, {}],
    ['NO_RIDER_AVAILABLE', true, { ...cooked, ready_at: ago(10) }, {}],
    ['OFFER_TIMEOUT_CASCADE', true, { ...cooked, ready_at: ago(10) }, { missedOffers: 2 }],
    ['ON_TIME', false, { accepted_at: ago(15), ready_at: ago(1) }, {}],
    ['RIDER_OFFLINE', true, { ...riding, status: 'PICKED_UP' }, { riderOnline: false }],
    ['DELIVERY_IN_TRANSIT_DELAY', true, { ...riding, status: 'PICKED_UP' }, { riderOnline: true }],
    ['ON_TIME', false, { ...riding, status: 'PICKED_UP' }, { riderOnline: true, tripMinutes: 15 }],
    ['ON_TIME', false, { ...riding, status: 'DELIVERED', delivered_at: ago(10) }, {}],
    ['ORDER_CANCELLED', false, { status: 'CANCELLED', cancelled_at: ago(1) }, {}],
  ] as const)('gives %s (delayed: %s)', (category, delayed, order, rest) => {
    expect(classify(order, rest)).toMatchObject({ delay_category: category, is_delayed: delayed });
  });
});
