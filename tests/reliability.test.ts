import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { retry } from '../src/common/retry.js';
import { pool, withTransaction } from '../src/config/db.js';
import { signToken } from '../src/modules/auth/token.js';
import { ProviderError } from '../src/modules/support/support.model.js';
import { pauseAfter } from '../src/modules/support/support.service.js';
import { type Actor, createActors, paymentEvent, post, sendWebhook } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

let customer: Actor, restaurants: Actor[];
beforeAll(async () => {
  const actors = await createActors();
  customer = actors.customers[0]!;
  restaurants = actors.restaurants;
});
const place = (body: object, key?: string) => {
  const req = post('/api/orders', customer, { restaurant_id: restaurants[0]!.id, ...body });
  return key === undefined ? req : req.set('Idempotency-Key', key);
};
const withCode = (code: string) => Object.assign(new Error(`failed with ${code}`), { code });

describe('retry', () => {
  const options = { attempts: 4, baseMs: 100, maxMs: 250, isTransient: (e: unknown) => (e as Error).message === 'busy' };

  it('stops at the first success', async () => {
    const task = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue('done');
    expect(await retry(task, { ...options, baseMs: 1 })).toBe('done');
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last attempt, with growing pauses up to the limit', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const pauses: number[] = [];
    const task = vi.fn().mockRejectedValue(new Error('busy'));
    await expect(retry(task, { ...options, onRetry: (_e, _n, ms) => pauses.push(ms) })).rejects.toThrow('busy');
    expect(task).toHaveBeenCalledTimes(4);
    expect(pauses).toEqual([100, 200, 250]);
  });

  it('does not repeat a permanent failure', async () => {
    const task = vi.fn().mockRejectedValue(new Error('wrong password'));
    await expect(retry(task, options)).rejects.toThrow('wrong password');
    expect(task).toHaveBeenCalledTimes(1);
  });
});

describe('transactions', () => {
  it('run again after a real deadlock, and both succeed', async () => {
    const [a, b] = [restaurants[0]!.id, restaurants[1]!.id];
    let runs = 0;
    const swap = (first: string, second: string) =>
      withTransaction(async (tx) => {
        runs++;
        await tx.query('UPDATE users SET name = name WHERE id = $1', [first]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await tx.query('UPDATE users SET name = name WHERE id = $1', [second]);
        return 'saved';
      });
    expect(await Promise.all([swap(a, b), swap(b, a)])).toEqual(['saved', 'saved']);
    expect(runs).toBeGreaterThan(2);
  });

  it('do not run again after an error in the data', async () => {
    let runs = 0;
    const run = withTransaction(async (tx) => {
      runs++;
      await tx.query('SELECT 1 / 0');
    });
    await expect(run).rejects.toMatchObject({ code: '22012' });
    expect(runs).toBe(1);
  });

  it('do not run again when the connection breaks during COMMIT', async () => {
    let runs = 0;
    const run = withTransaction(async (tx) => {
      runs++;
      const query = tx.query.bind(tx);
      vi.spyOn(tx, 'query').mockImplementation(((sql: string) =>
        sql === 'COMMIT' ? Promise.reject(withCode('ECONNRESET')) : query(sql)) as never);
    });
    await expect(run).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(runs).toBe(1);
  });
});

describe('idempotency keys', () => {
  it('replay the same request, whatever the order of its fields', async () => {
    const key = randomUUID();
    const first = await place({ total: 50, items: [{ name: 'Tea', price: 5, size: 'L' }] }, key).expect(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();
    const again = await place({ items: [{ size: 'L', price: 5, name: 'Tea' }], total: 50 }, key).expect(200);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(again.body).not.toHaveProperty('request_hash');
  });

  it('refuse a different request', async () => {
    const key = randomUUID();
    await place({ total: 50 }, key).expect(201);
    for (const body of [{ total: 51 }, { total: 50, restaurant_id: restaurants[1]!.id }]) {
      expect((await place(body, key).expect(422)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
  });

  it('let one of two different parallel requests win', async () => {
    const key = randomUUID();
    const results = await Promise.all([10, 20, 10, 20].map((total) => place({ total }, key)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 422)).toHaveLength(2);
  });

  it('are validated', async () => {
    await place({}, 'x'.repeat(200)).expect(201);
    for (const key of ['', ' ', 'x'.repeat(201), 'a\tb']) {
      expect((await place({}, key).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('make it safe to try again after a lost connection, but only with a key', async () => {
    const query = pool.query.bind(pool);
    /** The insert reaches Postgres, but the answer gets lost. */
    const loseOneAnswer = () => {
      let lost = false;
      vi.spyOn(pool, 'query').mockImplementation((async (sql: string, params: unknown[]) => {
        const result = await query(sql, params);
        if (lost || !sql.includes('INSERT INTO orders')) return result;
        lost = true;
        throw withCode('ECONNRESET');
      }) as never);
    };
    const key = randomUUID();
    loseOneAnswer();
    await place({}, key).expect(200);
    vi.restoreAllMocks();
    const { rows } = await pool.query('SELECT 1 FROM orders WHERE idempotency_key LIKE $1', [`%:${key}`]);
    expect(rows).toHaveLength(1);

    loseOneAnswer();
    const without = await place({}).expect(503);
    expect(without.body.error.code).toBe('TEMPORARILY_UNAVAILABLE');
    expect(without.headers['retry-after']).toBe('1');
  });
});

describe('input that validation cannot catch', () => {
  it('gets a 400, not a 500', async () => {
    for (const body of [{ items: [{ name: 'a\u0000b' }] }, { address: 'a\u0000b' }]) {
      expect((await place(body).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
    }
    await sendWebhook(paymentEvent(randomUUID(), 1, { id: 'evt\u0000', type: 'other' })).expect(400);
  });

  it('gets a 409 when the user of the token is gone', async () => {
    const id = randomUUID();
    const ghost = { id, token: signToken({ id, role: 'customer' }) };
    const res = await post('/api/orders', ghost, { restaurant_id: restaurants[0]!.id }).expect(409);
    expect(res.body.error.code).toBe('REFERENCE_NOT_FOUND');
  });
});

describe('AI provider failures', () => {
  it('decide how long the provider is left alone', () => {
    expect(pauseAfter(new ProviderError('bad key', 401), 100)).toBe(600_000);
    expect(pauseAfter(new ProviderError('quota', 429), 100)).toBe(60_000);
    expect(pauseAfter(new ProviderError('quota', 429, 5_000), 100)).toBe(5_000);
    expect(pauseAfter(new ProviderError('overloaded', 503), 100)).toBe(15_000);
    expect(pauseAfter(new ProviderError('the model made a wrong tool call', 400), 100)).toBe(15_000);
    expect(pauseAfter(new Error('not based on tools'), 100)).toBe(0);
    expect(pauseAfter(new Error('timed out'), 7_000)).toBe(60_000);
  });
});
