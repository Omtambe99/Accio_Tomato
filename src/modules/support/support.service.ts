import { NotFoundError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { pool } from '../../config/db.js';
import { env } from '../../config/env.js';
import type { AuthUser } from '../auth/token.js';
import { loadOrderFor } from '../orders/orders.service.js';
import { answerWithGemini } from './support.gemini.js';
import type { Question } from './support.schema.js';
import { createToolbox, type Toolbox, type ToolName } from './support.tools.js';

/** Answers from the tools alone, using fixed sentences. */
async function answerFromTemplate(tools: Toolbox): Promise<{ answer: string; toolsUsed: ToolName[] }> {
  const [order, tracking, telemetry, delay] = await Promise.all([
    tools.get_order_snapshot(),
    tools.get_rider_tracking(),
    tools.get_dispatch_telemetry(),
    tools.classify_delay_reason(),
  ]);
  const sentences = [`${order.status_meaning} (status: ${order.status}).`];
  if (order.status === 'READY') {
    if (tracking.rider_assigned) sentences.push('A rider is on the way to collect it.');
    else if (telemetry.offers_made > 0) sentences.push('We are waiting for a rider to accept it.');
  }
  if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
    // Only an order that is moving forward gets an estimate.
    if (tracking.eta_seconds !== null && order.payment_status === 'PAID') {
      const minutes = Math.max(1, Math.round(tracking.eta_seconds / 60));
      sentences.push(`The estimated time left is about ${minutes} minute${minutes === 1 ? '' : 's'}.`);
    }
    sentences.push(delay.is_delayed ? `It is running late: ${delay.explanation}` : delay.explanation);
  } else if (delay.is_delayed) sentences.push(`It was late: ${delay.explanation}`);
  return {
    answer: sentences.join(' '),
    toolsUsed: ['get_order_snapshot', 'get_rider_tracking', 'get_dispatch_telemetry', 'classify_delay_reason'],
  };
}

/** After a slow failure, answers skip Gemini for a while instead of making every customer wait. */
const GEMINI_PAUSE_MS = 60_000;
const SLOW_MS = 3_000;
let geminiPausedUntil = 0;

async function latestOrderId(user: AuthUser): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1',
    [user.id],
  );
  if (!rows[0]) throw new NotFoundError('You have no orders yet', 'ORDER_NOT_FOUND');
  return rows[0].id;
}

export async function askSupport({ orderId, question }: Question, user: AuthUser) {
  const id = orderId ?? (await latestOrderId(user));
  await loadOrderFor(id, user);
  const tools = createToolbox(id);

  let result: Awaited<ReturnType<typeof answerFromTemplate>> | undefined;
  if (env.GEMINI_API_KEY && Date.now() >= geminiPausedUntil) {
    const startedAt = Date.now();
    result = await answerWithGemini(id, question, tools).catch((err: unknown) => {
      if (Date.now() - startedAt > SLOW_MS) geminiPausedUntil = Date.now() + GEMINI_PAUSE_MS;
      logger.warn({ err, orderId: id }, 'gemini could not answer, using the template');
      return undefined;
    });
  }
  result ??= await answerFromTemplate(tools);

  // These fields always come from the tools, never from the model.
  const [order, tracking, delay] = await Promise.all([
    tools.get_order_snapshot(),
    tools.get_rider_tracking(),
    tools.classify_delay_reason(),
  ]);
  return {
    order_id: id,
    answer: result.answer,
    grounded_status: order.status,
    eta_seconds: tracking.eta_seconds,
    delay_classification: {
      category: delay.delay_category,
      is_delayed: delay.is_delayed,
      reason: delay.explanation,
    },
    tools_used: result.toolsUsed,
  };
}
