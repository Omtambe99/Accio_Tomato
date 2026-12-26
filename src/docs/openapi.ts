import { z } from 'zod';
import { loginSchema, registerSchema, ROLES } from '../modules/auth/auth.schema.js';
import { actorsSchema } from '../modules/eval/eval.schema.js';
import { orderBodySchema } from '../modules/orders/orders.schema.js';
import { ORDER_STATUSES } from '../modules/orders/orders.state.js';

const fromZod = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input', unrepresentable: 'any' });

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ 'application/json': { schema } });
const body = (name: string) => ({ required: true, content: json(ref(name)) });
const ok = (description: string, schema: object) => ({ description, content: json(schema) });

const ERRORS: Record<number, string> = {
  400: 'Invalid request',
  401: 'Missing or invalid token',
  403: 'Not allowed',
  404: 'Not found',
  409: 'Conflicts with the current state',
  429: 'Too many requests',
};
const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, ok(ERRORS[c]!, ref('Error'))]));

const uuid = { type: 'string', format: 'uuid' };
const timestamp = { type: 'string', format: 'date-time' };
const nullable = (schema: object) => ({ ...schema, nullable: true });
const object = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
});
const list = (items: object) => ({ type: 'array', items });
const orderId = { name: 'id', in: 'path', required: true, schema: uuid };
const secured = [{ bearer: [] }, { cookie: [] }];

export function buildOpenApi({ evalHooks }: { evalHooks: boolean }) {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live',
      version: '0.1.0',
      description: 'Order dispatch and live tracking. Every error uses the `Error` schema.',
    },
    paths: {
      '/health': {
        get: {
          tags: ['system'],
          summary: 'Postgres and Redis connectivity',
          responses: { 200: { description: 'Healthy' }, 503: { description: 'A dependency is down' } },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['auth'],
          summary: 'Create an account',
          description: 'Creating an `admin` needs an admin token.',
          requestBody: body('Register'),
          responses: {
            201: ok('Created; also sets the `token` cookie', ref('Session')),
            ...errors(400, 403, 409, 429),
          },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['auth'],
          summary: 'Log in',
          requestBody: body('Login'),
          responses: { 200: ok('Logged in; also sets the `token` cookie', ref('Session')), ...errors(400, 401, 429) },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['auth'],
          summary: 'The current user',
          security: secured,
          responses: { 200: ok('The user', object({ user: ref('User') })), ...errors(401) },
        },
      },
      ...(evalHooks && {
        '/api/eval/actors': {
          post: {
            tags: ['eval'],
            summary: 'Create test riders, restaurants and customers with tokens',
            requestBody: body('CreateActors'),
            responses: { 201: ok('Created', ref('Actors')), ...errors(400) },
          },
        },
      }),
      '/api/orders': {
        post: {
          tags: ['orders'],
          summary: 'Place an order',
          description: 'Customers and admins. Repeating an `Idempotency-Key` returns the first order.',
          security: secured,
          parameters: [
            { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', minLength: 1, maxLength: 200 } },
          ],
          requestBody: body('CreateOrder'),
          responses: {
            200: ok('This key was already used; the first order', ref('Order')),
            201: ok('Created', ref('Order')),
            ...errors(400, 401, 403, 404, 429),
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['orders'],
          summary: 'Read an order',
          description: 'Its customer, its restaurant, its assigned rider, or an admin.',
          security: secured,
          parameters: [orderId],
          responses: { 200: ok('The order', ref('Order')), ...errors(400, 401, 403, 404) },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['orders'],
          summary: 'Move an order to its next status',
          description:
            'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. PLACED, ACCEPTED and READY can be CANCELLED. ' +
            '409 codes: `PAYMENT_REQUIRED`, `RIDER_NOT_ASSIGNED`, `INVALID_TRANSITION` (too late to cancel), ' +
            '`INVALID_STATE_TRANSITION` (any other illegal move).',
          security: secured,
          parameters: [orderId],
          requestBody: { required: true, content: json(object({ status: ref('OrderStatus') })) },
          responses: { 200: ok('The updated order', ref('Order')), ...errors(400, 401, 403, 404, 409) },
        },
      },
    },
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        cookie: { type: 'apiKey', in: 'cookie', name: 'token' },
      },
      schemas: {
        Register: fromZod(registerSchema),
        Login: fromZod(loginSchema),
        CreateOrder: fromZod(orderBodySchema),
        ...(evalHooks && {
          CreateActors: fromZod(actorsSchema),
          Actors: object({
            riders: list(object({ id: uuid, token: { type: 'string' }, capacity: { type: 'integer' } })),
            restaurants: list(object({ id: uuid, token: { type: 'string' } })),
            customers: list(object({ id: uuid, token: { type: 'string' } })),
          }),
        }),
        OrderStatus: { type: 'string', enum: [...ORDER_STATUSES] },
        User: object({
          id: uuid,
          email: { type: 'string' },
          name: { type: 'string' },
          role: { type: 'string', enum: [...ROLES] },
          capacity: { type: 'integer' },
          active_load: { type: 'integer' },
          lat: nullable({ type: 'number' }),
          lng: nullable({ type: 'number' }),
          created_at: timestamp,
        }),
        Session: object({ token: { type: 'string' }, user: ref('User') }),
        Order: object({
          id: uuid,
          status: ref('OrderStatus'),
          total: { type: 'number' },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          eta_seconds: nullable({ type: 'integer', description: 'Until delivery. Null once cancelled.' }),
          customer_id: uuid,
          restaurant_id: uuid,
          rider_id: nullable(uuid),
          items: list(object({ name: { type: 'string' }, quantity: { type: 'integer' }, price: { type: 'number' } })),
          pickup_lat: { type: 'number' },
          pickup_lng: { type: 'number' },
          dropoff_lat: { type: 'number' },
          dropoff_lng: { type: 'number' },
          delivery_address: nullable({ type: 'string' }),
          surge_multiplier: { type: 'number' },
          batch_group_id: nullable(uuid),
          created_at: timestamp,
          accepted_at: nullable(timestamp),
          ready_at: nullable(timestamp),
          assigned_at: nullable(timestamp),
          picked_up_at: nullable(timestamp),
          delivered_at: nullable(timestamp),
          cancelled_at: nullable(timestamp),
          updated_at: timestamp,
          status_history: list(
            object({
              from: nullable({ type: 'string' }),
              to: ref('OrderStatus'),
              at: timestamp,
              by: uuid,
              by_role: { type: 'string' },
            }),
          ),
        }),
        Error: object({
          error: object({
            code: { type: 'string', example: 'VALIDATION_ERROR' },
            message: { type: 'string' },
            details: list({ type: 'object' }),
          }),
        }),
      },
    },
  };
}
