import { z } from 'zod';
import { type Coords, extractCoords } from '../../utils/geo.js';
import { ORDER_STATUSES } from './orders.state.js';

export const MAX_TOTAL = 10_000_000;
/** Used for items sent without a price, and for orders sent without items. */
export const DEFAULT_ITEM_PRICE = 100;

const money = z.number().nonnegative().max(MAX_TOTAL);
const quantity = z.number().int().positive().max(1000);

const itemSchema = z.union([
  z.string().trim().min(1).max(200),
  z.looseObject({
    name: z.string().trim().min(1).max(200).optional(),
    quantity: quantity.optional(),
    qty: quantity.optional(),
    price: money.optional(),
    unit_price: money.optional(),
  }),
]);

export type OrderItem = { name: string; quantity: number; price: number; [extra: string]: unknown };

function normalizeItem(item: z.output<typeof itemSchema>): OrderItem {
  if (typeof item === 'string') return { name: item, quantity: 1, price: DEFAULT_ITEM_PRICE };
  const { name, quantity: q, qty, price, unit_price, ...extra } = item;
  return {
    ...extra,
    name: name ?? 'Item',
    quantity: q ?? qty ?? 1,
    price: price ?? unit_price ?? DEFAULT_ITEM_PRICE,
  };
}

const point = z.looseObject({}).transform((value, ctx): Coords => {
  const coords = extractCoords(value);
  if (coords) return coords;
  ctx.addIssue({ code: 'custom', message: 'Expected a valid position such as { "lat": 12.97, "lng": 77.59 }' });
  return z.NEVER;
});

const POSITION_KEYS = ['lat', 'lng', 'lon', 'latitude', 'longitude', 'coordinates', 'location'];

type Address = { text: string | null; coords: Coords | null };

const address = z.union([
  z
    .string()
    .trim()
    .min(1)
    .max(500)
    .transform((text): Address => ({ text, coords: null })),
  z.looseObject({}).transform((value, ctx): Address => {
    const coords = extractCoords(value);
    if (!coords && POSITION_KEYS.some((k) => value[k] !== undefined)) {
      ctx.addIssue({ code: 'custom', message: 'The address has an invalid position' });
      return z.NEVER;
    }
    const text = Object.values(value)
      .filter((v) => typeof v === 'string')
      .join(', ')
      .slice(0, 500);
    return { text: text || null, coords };
  }),
]);

/** The documented request body. `createOrderSchema` also accepts the aliases below. */
export const orderBodySchema = z.object({
  restaurant_id: z.guid(),
  customer_id: z.guid().optional().describe('Admins only: the customer to order for'),
  items: z.array(itemSchema).min(1).max(100).optional(),
  total: money.optional().describe('Defaults to the sum of price x quantity'),
  delivery_address: address.optional().describe('Text, or an object that may include lat and lng'),
  dropoff: point.optional().describe('{ lat, lng }. Defaults to a point near the restaurant'),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
});

const ALIASES: Record<string, string> = {
  address: 'delivery_address',
  delivery_location: 'dropoff',
  dropoff_location: 'dropoff',
};

/** Accepts camelCase keys and a few common names, without overriding a documented key. */
function normalizeKeys(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const documented: Record<string, unknown> = {};
  const aliased: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const name = ALIASES[snake] ?? snake;
    (name === key ? documented : aliased)[name] = value;
  }
  return { ...aliased, ...documented };
}

export const createOrderSchema = z.preprocess(
  normalizeKeys,
  orderBodySchema
    .refine((b) => (b.dropoff_lat === undefined) === (b.dropoff_lng === undefined), {
      path: ['dropoff_lat'],
      message: 'dropoff_lat and dropoff_lng must be sent together',
    })
    .transform((b, ctx) => {
      const items = (b.items ?? ['Item']).map(normalizeItem);
      const total = b.total ?? items.reduce((sum, i) => sum + i.price * i.quantity, 0);
      if (total > MAX_TOTAL) {
        ctx.addIssue({ code: 'custom', path: ['total'], message: `The total must be at most ${MAX_TOTAL}` });
        return z.NEVER;
      }
      const flat =
        b.dropoff_lat !== undefined && b.dropoff_lng !== undefined ? { lat: b.dropoff_lat, lng: b.dropoff_lng } : null;
      return {
        restaurantId: b.restaurant_id,
        customerId: b.customer_id,
        items,
        total: Math.round(total * 100) / 100,
        deliveryAddress: b.delivery_address?.text ?? null,
        dropoff: b.dropoff ?? flat ?? b.delivery_address?.coords ?? null,
      };
    }),
);
export type CreateOrderInput = z.output<typeof createOrderSchema>;

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[\x20-\x7e]*$/)
  .optional();

export const updateStatusSchema = z.object({
  status: z.string().trim().toUpperCase().pipe(z.enum(ORDER_STATUSES)),
});
