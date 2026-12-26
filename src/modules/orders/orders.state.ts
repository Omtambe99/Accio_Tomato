import type { Role } from '../auth/auth.schema.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const RESTAURANT: readonly Role[] = ['restaurant', 'admin'];
const RIDER: readonly Role[] = ['rider', 'admin'];
const CANCEL: readonly Role[] = ['customer', 'restaurant', 'admin'];

/** Every legal move and the roles that may make it. Anything missing here is illegal. */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
  PLACED: { ACCEPTED: RESTAURANT, CANCELLED: CANCEL },
  // Accepting twice is a no-op, so a restaurant can safely retry.
  ACCEPTED: { ACCEPTED: RESTAURANT, READY: RESTAURANT, CANCELLED: CANCEL },
  READY: { PICKED_UP: RIDER, CANCELLED: CANCEL },
  PICKED_UP: { DELIVERED: RIDER },
  DELIVERED: {},
  CANCELLED: {},
};

/** The roles that may move an order from `from` to `to`, or null if nobody may. */
export function rolesForTransition(from: OrderStatus, to: OrderStatus): readonly Role[] | null {
  return TRANSITIONS[from][to] ?? null;
}

export function allowedNext(from: OrderStatus): OrderStatus[] {
  return (Object.keys(TRANSITIONS[from]) as OrderStatus[]).filter((to) => to !== from);
}
