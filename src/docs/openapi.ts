import { z } from 'zod';
import { loginSchema, registerSchema, ROLES } from '../modules/auth/auth.schema.js';
import { actorsSchema } from '../modules/eval/eval.schema.js';
import { orderBodySchema } from '../modules/orders/orders.schema.js';
import { paymentEventSchema } from '../modules/payments/payments.schema.js';
import { locationBodySchema } from '../modules/riders/riders.schema.js';
import { askBodySchema } from '../modules/support/support.schema.js';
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
  422: 'Valid, but contradicts an earlier request or the order',
  429: 'Too many requests',
  503: 'Very busy; try again after `Retry-After`',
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
const riderId = { name: 'id', in: 'path', required: true, schema: uuid, description: 'Rider id' };
const offerId = { name: 'offerId', in: 'path', required: true, schema: uuid };
const orderId = { name: 'id', in: 'path', required: true, schema: uuid };
const secured = [{ bearer: [] }, { cookie: [] }];

export function buildOpenApi({ evalHooks }: { evalHooks: boolean }) {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live',
      version: '1.0.0',
      description:
        'Order dispatch and live tracking. Every error uses the `Error` schema.\n\n' +
        'Limited routes return `X-RateLimit-Limit` and `X-RateLimit-Remaining`, and `Retry-After` with a 429.\n\n' +
        '**WebSocket:** connect to `/ws?token=<jwt>`, then send `{"action":"subscribe","order_id":"<uuid>"}`. ' +
        'You receive the same events as from `/api/orders/{id}/track`.',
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
          description:
            'Customers and admins. Sending the same request again with the same `Idempotency-Key` returns the first ' +
            'order with `Idempotency-Replayed: true`. The same key with a different request gets `422 IDEMPOTENCY_KEY_REUSED`.',
          security: secured,
          parameters: [
            { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', minLength: 1, maxLength: 200 } },
          ],
          requestBody: body('CreateOrder'),
          responses: {
            200: ok('This key was already used; the first order', ref('Order')),
            201: ok('Created', ref('Order')),
            ...errors(400, 401, 403, 404, 422, 429, 503),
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
          responses: { 200: ok('The updated order', ref('Order')), ...errors(400, 401, 403, 404, 409, 429) },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['tracking'],
          summary: 'Follow an order live (server-sent events)',
          description:
            'Starts with a `snapshot` event. Then sends `status`, `rider_assigned` and `location` events, each with a ' +
            '`TrackEvent` as data. A `: keep-alive` comment follows every 15 seconds. The stream closes after ' +
            'DELIVERED or CANCELLED.',
          security: secured,
          parameters: [
            orderId,
            { name: 'token', in: 'query', schema: { type: 'string' }, description: 'JWT, for browser EventSource' },
          ],
          responses: {
            200: { description: 'Event stream', content: { 'text/event-stream': { schema: ref('TrackEvent') } } },
            ...errors(400, 401, 403, 404, 429),
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['riders'],
          summary: 'Send a location ping',
          description: 'Send one every 5 seconds. A rider who is silent for 60 seconds goes offline and gets no offers.',
          security: secured,
          parameters: [riderId],
          requestBody: body('Location'),
          responses: {
            200: ok(
              'Stored',
              object({
                rider_id: uuid,
                lat: { type: 'number' },
                lng: { type: 'number' },
                updated_at: timestamp,
                active_orders: { type: 'integer' },
              }),
            ),
            ...errors(400, 401, 403, 404, 429),
          },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['riders'],
          summary: 'Open offers for a rider',
          security: secured,
          parameters: [riderId],
          responses: {
            200: ok(
              'Offers that can still be accepted',
              object({ offers: list(object({ offer_id: uuid, order_id: uuid, expires_at: timestamp })) }),
            ),
            ...errors(400, 401, 403, 404, 429),
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['riders'],
          summary: 'Accept an offer',
          description: '409 codes: `OFFER_EXPIRED`, `OFFER_NOT_AVAILABLE`, `RIDER_AT_CAPACITY`.',
          security: secured,
          parameters: [riderId, offerId],
          responses: {
            200: ok(
              'The order is assigned to the rider',
              object({ offer_id: uuid, order_id: uuid, status: { type: 'string', enum: ['ACCEPTED'] }, order: ref('Order') }),
            ),
            ...errors(400, 401, 403, 404, 409, 429),
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/decline': {
        post: {
          tags: ['riders'],
          summary: 'Decline an offer, so the next rider gets it at once',
          security: secured,
          parameters: [riderId, offerId],
          responses: {
            200: ok('Declined', object({ offer_id: uuid, status: { type: 'string', enum: ['DECLINED'] } })),
            ...errors(400, 401, 403, 404, 409, 429),
          },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['payments'],
          summary: 'Receive a signed payment event',
          description:
            '`payment.succeeded` marks the order as paid and accepts it. An event id that was handled before changes ' +
            'nothing and returns `{"status":"ignored_duplicate","idempotent":true}`. ' +
            '401 codes: `INVALID_SIGNATURE`, `REPLAY_TIMESTAMP_EXPIRED`.',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: '`t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`',
            },
          ],
          requestBody: body('PaymentEvent'),
          responses: { 200: ok('Handled', ref('WebhookResult')), ...errors(400, 401, 404, 422) },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['support'],
          summary: 'Ask about an order',
          description: 'Answers from order data read through tools. Customers can ask about their own orders.',
          security: secured,
          requestBody: body('SupportQuestion'),
          responses: { 200: ok('The answer', ref('SupportAnswer')), ...errors(400, 401, 403, 404, 429) },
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
        Location: fromZod(locationBodySchema),
        PaymentEvent: fromZod(paymentEventSchema),
        WebhookResult: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['processed', 'ignored_duplicate', 'ignored_event_type'] },
            idempotent: { type: 'boolean' },
            order_id: uuid,
            order_status: ref('OrderStatus'),
            payment_status: { type: 'string' },
          },
        },
        SupportQuestion: fromZod(askBodySchema),
        SupportAnswer: object({
          order_id: uuid,
          answer: { type: 'string' },
          grounded_status: ref('OrderStatus'),
          eta_seconds: nullable({ type: 'integer' }),
          delay_classification: object({
            category: {
              type: 'string',
              enum: [
                'ON_TIME',
                'PAYMENT_PENDING',
                'KITCHEN_PREP_DELAY',
                'NO_RIDER_AVAILABLE',
                'OFFER_TIMEOUT_CASCADE',
                'RIDER_OFFLINE',
                'DELIVERY_IN_TRANSIT_DELAY',
                'ORDER_CANCELLED',
              ],
            },
            is_delayed: { type: 'boolean' },
            reason: { type: 'string' },
          }),
          tools_used: list({ type: 'string' }),
        }),
        TrackEvent: object({
          type: { type: 'string', enum: ['snapshot', 'status', 'rider_assigned', 'location'] },
          order_id: uuid,
          status: ref('OrderStatus'),
          rider_id: nullable(uuid),
          rider_location: nullable(object({ lat: { type: 'number' }, lng: { type: 'number' } })),
          distance_meters: nullable({ type: 'integer', description: 'Estimated road distance left' }),
          eta_seconds: nullable({ type: 'integer' }),
          updated_at: timestamp,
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
              by: { type: 'string', description: 'User id, or `payment-webhook`' },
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
