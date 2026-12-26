import { pool } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import { enqueueDispatch } from './dispatch.queue.js';
import { expireOffer } from './offers.service.js';
import { WAITING_ORDERS_KEY } from './waiting.js';

const BATCH = 500;

/**
 * Repairs what a crash or a Redis outage between COMMIT and the follow-up work can leave behind.
 * Every step is harmless when nothing is wrong, and when several instances run it at once.
 */
export async function recoverDispatch(): Promise<void> {
  // Offers whose timeout job was lost. The margin leaves normal timeouts to the timeout worker.
  const { rows: overdue } = await pool.query<{ id: string }>(
    `SELECT id FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at < now() - INTERVAL '2 seconds' ORDER BY expires_at LIMIT $1`,
    [BATCH],
  );
  for (const { id } of overdue) await expireOffer(id);

  // Waiting orders without an open offer. If their job still exists, its id makes this a no-op.
  const { rows: waiting } = await pool.query<{ id: string; offers: number }>(
    `SELECT o.id, (SELECT count(*)::int FROM dispatch_offers f WHERE f.order_id = o.id) AS offers
     FROM orders o
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM dispatch_offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY o.ready_at LIMIT $1`,
    [BATCH],
  );
  await Promise.all(waiting.map((o) => enqueueDispatch(o.id, o.offers)));

  // Orders that no longer wait but still count towards surge.
  const counted = await redis.zrange(WAITING_ORDERS_KEY, 0, -1);
  if (counted.length === 0) return;
  const { rows: valid } = await pool.query<{ id: string }>(
    `SELECT id FROM orders WHERE id = ANY($1) AND status = 'READY' AND rider_id IS NULL`,
    [counted],
  );
  const validIds = new Set(valid.map((o) => o.id));
  const stale = counted.filter((id) => !validIds.has(id));
  if (stale.length > 0) await redis.zrem(WAITING_ORDERS_KEY, ...stale);
}
