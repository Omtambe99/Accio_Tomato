import type { OrderRow } from '../orders/orders.service.js';

export type DelayCategory =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'OFFER_TIMEOUT_CASCADE'
  | 'RIDER_OFFLINE'
  | 'DELIVERY_IN_TRANSIT_DELAY'
  | 'ORDER_CANCELLED';

export type DelayReport = {
  delay_category: DelayCategory;
  is_delayed: boolean;
  minutes_elapsed: number;
  explanation: string;
};

export type DelayInput = {
  order: Pick<
    OrderRow,
    | 'status'
    | 'payment_status'
    | 'rider_id'
    | 'created_at'
    | 'accepted_at'
    | 'ready_at'
    | 'assigned_at'
    | 'picked_up_at'
    | 'delivered_at'
    | 'cancelled_at'
  >;
  /** Offers that riders declined or left unanswered. */
  missedOffers: number;
  riderOnline: boolean | null;
  /** Expected drive from pickup to drop-off. */
  tripMinutes: number;
};

/** How long each stage may take, in minutes, before it counts as a delay. */
const LIMIT = { payment: 5, kitchen: 20, assignment: 2, pickup: 15, tripSlack: 10 };

const minutes = (from: Date, to: Date) => Math.max(0, (to.getTime() - from.getTime()) / 60_000);
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/**
 * Names the first stage that took too long, from timestamps alone, so the same data always gives
 * the same answer. Works for open orders and, looking back, for delivered ones.
 */
export function classifyDelay({ order, missedOffers, riderOnline, tripMinutes }: DelayInput, now: Date): DelayReport {
  const end = order.delivered_at ?? order.cancelled_at ?? now;
  const report = (delay_category: DelayCategory, is_delayed: boolean, explanation: string): DelayReport => ({
    delay_category,
    is_delayed,
    minutes_elapsed: Math.round(minutes(order.created_at, end)),
    explanation,
  });

  if (order.status === 'CANCELLED') return report('ORDER_CANCELLED', false, 'The order was cancelled.');

  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    const why = order.payment_status === 'FAILED' ? 'The payment failed' : 'The payment has not been confirmed yet';
    const late = minutes(order.created_at, now) > LIMIT.payment;
    return report('PAYMENT_PENDING', late, `${why}, so the restaurant cannot accept the order.`);
  }

  const kitchen = minutes(order.accepted_at ?? order.created_at, order.ready_at ?? end);
  if (kitchen > LIMIT.kitchen) {
    const verb = order.ready_at ? 'took' : 'has taken';
    return report('KITCHEN_PREP_DELAY', true, `The restaurant ${verb} ${Math.round(kitchen)} minutes to prepare the food.`);
  }
  if (!order.ready_at) return report('ON_TIME', false, 'The restaurant is preparing the food within the usual time.');

  const assignment = minutes(order.ready_at, order.assigned_at ?? end);
  const searching = !order.rider_id;
  if (missedOffers > 0 && (searching || assignment > LIMIT.assignment)) {
    return report(
      'OFFER_TIMEOUT_CASCADE',
      true,
      `${plural(missedOffers, 'delivery offer')} went unanswered or ${missedOffers === 1 ? 'was' : 'were'} declined ` +
        `${searching ? 'and the order is being offered to other riders' : 'before a rider accepted'}.`,
    );
  }
  if (assignment > LIMIT.assignment) {
    return report(
      'NO_RIDER_AVAILABLE',
      true,
      searching
        ? `The food is ready, but no rider has been free nearby for ${Math.round(assignment)} minutes.`
        : `It took ${Math.round(assignment)} minutes to find a free rider.`,
    );
  }
  if (searching) return report('ON_TIME', false, 'The food is ready and a rider is being assigned.');

  if (order.status !== 'DELIVERED' && riderOnline === false) {
    return report('RIDER_OFFLINE', true, 'The rider has not sent a location for over a minute.');
  }

  const toPickup = minutes(order.assigned_at ?? order.ready_at, order.picked_up_at ?? end);
  if (toPickup > LIMIT.pickup) {
    return report('DELIVERY_IN_TRANSIT_DELAY', true, `The rider needed ${Math.round(toPickup)} minutes to collect the food.`);
  }
  if (order.picked_up_at) {
    const trip = minutes(order.picked_up_at, end);
    if (trip > tripMinutes + LIMIT.tripSlack) {
      return report(
        'DELIVERY_IN_TRANSIT_DELAY',
        true,
        `The trip has taken ${Math.round(trip)} minutes instead of about ${Math.max(1, Math.round(tripMinutes))}.`,
      );
    }
  }
  return report(
    'ON_TIME',
    false,
    order.status === 'DELIVERED' ? 'Every stage took the usual time.' : 'The rider is on schedule.',
  );
}
