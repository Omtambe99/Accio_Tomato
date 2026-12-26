import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../src/config/db.js';
import { createActors, get, orderAt, post, setStatus } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('overload', () => {
  it('turns new orders away with a 503, but keeps running orders moving', async () => {
    const actors = await createActors();
    const [customer, restaurant, rider] = [actors.customers[0]!, actors.restaurants[0]!, actors.riders[0]!];
    const id = await orderAt('ACCEPTED', { customer, restaurant, rider });

    vi.spyOn(pool, 'waitingCount', 'get').mockReturnValue(1_000_000);
    const refused = await post('/api/orders', customer, { restaurant_id: restaurant.id }).expect(503);
    expect(refused.body.error.code).toBe('OVERLOADED');
    expect(refused.headers['retry-after']).toBe('1');
    await get(`/api/orders/${id}`, customer).expect(503);
    await setStatus(id, 'READY', restaurant).expect(200);
  });

  it('answers 503 instead of 500 when no database connection becomes free', async () => {
    const { restaurants, customers } = await createActors();
    vi.spyOn(pool, 'query').mockRejectedValue(new Error('timeout exceeded when trying to connect'));
    const res = await post('/api/orders', customers[0]!, { restaurant_id: restaurants[0]!.id }).expect(503);
    expect(res.body.error.code).toBe('OVERLOADED');
  });
});
