import type pg from 'pg';
import { afterCommit } from '../../common/background.js';
import { AppError, NotFoundError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { withTransaction } from '../../config/db.js';
import type { OrderRow } from '../orders/orders.service.js';
import { publishTrackEvent } from '../tracking/tracking.events.js';
import { paymentEventSchema, type WebhookEvent } from './payments.schema.js';

const DUPLICATE = { status: 'ignored_duplicate', idempotent: true } as const;
const cents = (amount: number) => Math.round(amount * 100);

/** Records the event id. False means it was handled before. */
async function claimEvent(tx: pg.PoolClient, event: WebhookEvent, orderId: string | null): Promise<boolean> {
  const { rowCount } = await tx.query(
    `INSERT INTO processed_webhooks (event_id, event_type, order_id, payload) VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO NOTHING`,
    [event.id, event.type, orderId, JSON.stringify(event)],
  );
  return rowCount === 1;
}

/** Marks the order as paid and, if the restaurant is still waiting for that, accepts it. */
async function applySuccess(tx: pg.PoolClient, orderId: string): Promise<OrderRow> {
  const { rows } = await tx.query<OrderRow>(
    `UPDATE orders SET
       payment_status = 'PAID',
       updated_at = clock_timestamp(),
       accepted_at = CASE WHEN status = 'PLACED' THEN clock_timestamp() ELSE accepted_at END,
       status_history = CASE WHEN status = 'PLACED' THEN status_history || jsonb_build_object(
         'from', status, 'to', 'ACCEPTED', 'at', clock_timestamp(), 'by', 'payment-webhook', 'by_role', 'system')
         ELSE status_history END,
       status = CASE WHEN status = 'PLACED' THEN 'ACCEPTED' ELSE status END
     WHERE id = $1 RETURNING *`,
    [orderId],
  );
  return rows[0]!;
}

/** Applies a verified event exactly once. A rejected event is not recorded, so it can be sent again. */
export async function processWebhook(event: WebhookEvent) {
  const payment = paymentEventSchema.safeParse(event);
  const handled = event.type === 'payment.succeeded' || event.type === 'payment.failed';
  if (!handled || !payment.success) {
    const isNew = await withTransaction((tx) => claimEvent(tx, event, null));
    return isNew ? { status: 'ignored_event_type' } : DUPLICATE;
  }

  const { order_id: orderId, amount } = payment.data.data;
  const { before, after } = await withTransaction(async (tx) => {
    const { rows } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = rows[0];
    if (!order) throw new NotFoundError('That order does not exist', 'ORDER_NOT_FOUND');
    if (!(await claimEvent(tx, event, orderId))) return { before: order, after: null };

    if (event.type === 'payment.failed') {
      // A failure that arrives late must not undo a payment that succeeded.
      const { rows: failed } = await tx.query<OrderRow>(
        `UPDATE orders SET payment_status = 'FAILED', updated_at = clock_timestamp()
         WHERE id = $1 AND payment_status = 'PENDING' RETURNING *`,
        [orderId],
      );
      return { before: order, after: failed[0] ?? order };
    }
    if (cents(amount) !== cents(order.total)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount does not match the order total', [
        { amount, total: order.total },
      ]);
    }
    return { before: order, after: await applySuccess(tx, orderId) };
  });
  if (!after) return DUPLICATE;

  if (after.status === 'CANCELLED' && after.payment_status === 'PAID') {
    logger.warn({ orderId, eventId: event.id }, 'payment received for a cancelled order; refund it');
  }
  if (after.status !== before.status) await afterCommit(publishTrackEvent('status', after));
  return {
    status: 'processed',
    order_id: orderId,
    order_status: after.status,
    payment_status: after.payment_status,
  };
}
