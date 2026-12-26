import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { redis } from '../src/config/redis.js';
import { rateLimiter } from '../src/middlewares/rateLimiter.js';
import { app, createActors, createAdmin, get, NEAR, post } from './helpers.js';

const newUser = (extra: object = {}) => ({
  email: `${randomUUID()}@test.invalid`,
  password: 'correct horse',
  name: 'Asha',
  ...extra,
});
const errorShape = { error: { code: expect.any(String), message: expect.any(String), details: expect.any(Array) } };

describe('auth', () => {
  it('registers, logs in, and reads the user by header and by cookie', async () => {
    const user = newUser({ role: 'rider', capacity: 3 });
    const registered = await post('/api/auth/register', null, user).expect(201);
    expect(registered.body.user).toMatchObject({ email: user.email, role: 'rider', capacity: 3 });
    expect(JSON.stringify(registered.body)).not.toContain('password');

    const login = await post('/api/auth/login', null, { ...user, email: user.email.toUpperCase() }).expect(200);
    await get('/api/auth/me', { id: '', token: login.body.token }).expect(200);
    const byCookie = await request(app).get('/api/auth/me').set('Cookie', login.headers['set-cookie']!).expect(200);
    expect(byCookie.body.user.id).toBe(registered.body.user.id);
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const user = newUser();
    await post('/api/auth/register', null, user).expect(201);
    const wrong = await post('/api/auth/login', null, { ...user, password: 'nope' }).expect(401);
    const unknown = await post('/api/auth/login', null, newUser()).expect(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it('rejects a taken email', async () => {
    const user = newUser();
    await post('/api/auth/register', null, user).expect(201);
    const res = await post('/api/auth/register', null, user).expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('lets only an admin create an admin', async () => {
    await post('/api/auth/register', null, newUser({ role: 'admin' })).expect(403);
    await post('/api/auth/register', await createAdmin(), newUser({ role: 'admin' })).expect(201);
  });

  it('rejects missing, forged, unsigned and expired tokens', async () => {
    const sub = randomUUID();
    const tokens = [
      jwt.sign({ role: 'admin' }, 'another-secret', { subject: sub }),
      jwt.sign({ role: 'admin' }, '', { subject: sub, algorithm: 'none' }),
      jwt.sign({ role: 'admin' }, process.env.JWT_SECRET!, { subject: sub, expiresIn: -1 }),
      jwt.sign({ role: 'root' }, process.env.JWT_SECRET!, { subject: sub }),
    ];
    await request(app).get('/api/auth/me').expect(401);
    for (const token of tokens) {
      const res = await get('/api/auth/me', { id: sub, token }).expect(401);
      expect(res.body).toEqual(errorShape);
    }
  });
});

describe('errors', () => {
  it('uses one format everywhere', async () => {
    const invalid = await post('/api/auth/register', null, { email: 'x' }).expect(400);
    expect(invalid.body).toEqual(errorShape);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    expect(invalid.body.error.details.map((d: { path: string }) => d.path)).toContain('email');

    const badJson = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"a":')
      .expect(400);
    expect(badJson.body.error.code).toBe('INVALID_JSON');

    const noRoute = await request(app).get('/nope').expect(404);
    expect(noRoute.body).toEqual(errorShape);
  });
});

describe('eval hook', () => {
  it('returns exactly the documented shape', async () => {
    const actors = await createActors();
    expect(Object.keys(actors)).toEqual(['riders', 'restaurants', 'customers']);
    expect(Object.keys(actors.riders[0]!).sort()).toEqual(['capacity', 'id', 'token']);
    expect(Object.keys(actors.restaurants[0]!).sort()).toEqual(['id', 'token']);
    expect(Object.keys(actors.customers[0]!).sort()).toEqual(['id', 'token']);
    expect(actors.riders.map((r) => r.capacity)).toEqual([2, 2]);
  });

  it('puts riders online near the given point', async () => {
    const { id } = (await createActors()).riders[0]!;
    const [position] = await redis.geopos('riders:geo', id);
    expect(Number(position![0])).toBeCloseTo(NEAR.lng, 1);
    expect(Date.now() - Number(await redis.zscore('riders:heartbeat', id))).toBeLessThan(10_000);
    expect(await redis.hgetall(`rider:meta:${id}`)).toMatchObject({ capacity: '2', active_load: '0' });
    expect(await redis.ttl(`rider:online:${id}`)).toBeGreaterThan(50);
  });

  it('defaults the capacity to 2 and is absent when disabled', async () => {
    const res = await post('/api/eval/actors', null, { riders: 1, near: NEAR }).expect(201);
    expect(res.body.riders[0].capacity).toBe(2);
    await request(createApp({ evalHooks: false })).post('/api/eval/actors').send({ riders: 1 }).expect(404);
  });
});

describe('docs and health', () => {
  it('serves both', async () => {
    const spec = await request(app).get('/openapi.json').expect(200);
    expect(spec.body.openapi).toMatch(/^3\.0/);
    expect(Object.keys(spec.body.paths)).toContain('/api/orders/{id}/status');
    await request(app).get('/docs/').expect(200).expect('Content-Type', /html/);
    await request(app).get('/health').expect(200, { status: 'ok', checks: { postgres: true, redis: true } });
  });
});

describe('rate limiter', () => {
  it('returns 429 after the limit', async () => {
    const { default: express } = await import('express');
    const { errorHandler } = await import('../src/common/errorHandler.js');
    const limited = express();
    limited.get('/', rateLimiter({ scope: `test-${randomUUID()}`, perMinute: 2 }), (_req, res) => void res.json({}));
    limited.use(errorHandler);
    await request(limited).get('/').expect(200).expect('X-RateLimit-Limit', '2').expect('X-RateLimit-Remaining', '1');
    await request(limited).get('/').expect(200);
    const res = await request(limited).get('/').expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });
});
