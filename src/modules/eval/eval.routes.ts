import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { z } from 'zod';
import { validated } from '../../common/validate.js';
import { pool } from '../../config/db.js';
import { type Coords, randomPointNear } from '../../utils/geo.js';
import type { Role } from '../auth/auth.schema.js';
import { signToken } from '../auth/token.js';
import { seedOnlineRiders } from '../riders/riders.store.js';
import { actorsSchema } from './eval.schema.js';

const RIDER_SPREAD_M = 1_500;
const RESTAURANT_SPREAD_M = 500;

type Actor = { id: string; role: Role; capacity: number; position: Coords | null };

async function createActors(input: z.output<typeof actorsSchema>) {
  const make = (n: number, role: Role, capacity: number, spread?: number): Actor[] =>
    Array.from({ length: n }, () => ({
      id: randomUUID(),
      role,
      capacity,
      position: spread === undefined ? null : randomPointNear(input.near, spread),
    }));

  const riders = make(input.riders, 'rider', input.rider_capacity, RIDER_SPREAD_M);
  const restaurants = make(input.restaurants, 'restaurant', 1, RESTAURANT_SPREAD_M);
  const customers = make(input.customers, 'customer', 1);
  const all = [...riders, ...restaurants, ...customers];

  // '!' is not a bcrypt hash, so nobody can log in to these accounts with a password.
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, role, capacity, lat, lng)
     SELECT id, role || '-' || id || '@eval.invalid', '!', 'Eval ' || role, role, capacity, lat, lng
     FROM unnest($1::uuid[], $2::text[], $3::int[], $4::float8[], $5::float8[]) AS t (id, role, capacity, lat, lng)`,
    [
      all.map((a) => a.id),
      all.map((a) => a.role),
      all.map((a) => a.capacity),
      all.map((a) => a.position?.lat ?? null),
      all.map((a) => a.position?.lng ?? null),
    ],
  );
  await seedOnlineRiders(riders.map((r) => ({ id: r.id, capacity: r.capacity, ...r.position! })));

  const withToken = (a: Actor) => ({ id: a.id, token: signToken(a) });
  return {
    riders: riders.map((r) => ({ ...withToken(r), capacity: r.capacity })),
    restaurants: restaurants.map(withToken),
    customers: customers.map(withToken),
  };
}

/** Test hook. It issues tokens without a login, so the app mounts it only when enabled. */
export function evalRouter(): Router {
  const router = Router();
  router.post(
    '/actors',
    validated({ body: actorsSchema }, async (_req, res, { body }) => {
      res.status(201).json(await createActors(body));
    }),
  );
  return router;
}
