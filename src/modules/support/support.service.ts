import { NotFoundError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { retry } from '../../common/retry.js';
import { pool } from '../../config/db.js';
import { env } from '../../config/env.js';
import type { AuthUser } from '../auth/token.js';
import { loadOrderFor } from '../orders/orders.service.js';
import { gemini } from './support.gemini.js';
import { groq } from './support.groq.js';
import { type Answer, answerWithModel, ProviderError, type StartConversation } from './support.model.js';
import type { Question } from './support.schema.js';
import { createToolbox, type Toolbox } from './support.tools.js';

/** Answers from the tools alone, using fixed sentences. */
async function answerFromTemplate(tools: Toolbox): Promise<Answer> {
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

type Provider = { name: string; start: StartConversation; pausedUntil: number };

/** Tried in this order. A provider without a key is left out. */
const providers: Provider[] = [
  ...(env.GEMINI_API_KEY ? [{ name: 'gemini', start: gemini(), pausedUntil: 0 }] : []),
  ...(env.GROQ_API_KEY ? [{ name: 'groq', start: groq(), pausedUntil: 0 }] : []),
];

const SLOW_MS = 3_000;

/**
 * How long to leave a provider alone after a failure, so customers do not wait for calls that will
 * fail again. A wrong key or model name stays wrong, a used-up quota comes back, an overload passes.
 */
export function pauseAfter(err: unknown, tookMs: number): number {
  if (err instanceof ProviderError) {
    if (err.kind === 'permanent') return 10 * 60_000;
    if (err.kind === 'rate_limited') return Math.min(err.retryAfterMs ?? 60_000, 10 * 60_000);
    return 15_000;
  }
  return tookMs > SLOW_MS ? 60_000 : 0;
}

async function answerFromModels(orderId: string, question: string, tools: Toolbox): Promise<Answer | null> {
  for (const provider of providers) {
    const startedAt = Date.now();
    if (startedAt < provider.pausedUntil) continue;
    try {
      const answer = await retry(() => answerWithModel(provider.start, orderId, question, tools), {
        attempts: 2,
        baseMs: 300,
        maxMs: 300,
        // Only a quick overload is worth a second try. The next provider is faster than waiting.
        isTransient: (err) =>
          err instanceof ProviderError && err.kind === 'transient' && Date.now() - startedAt < SLOW_MS,
      });
      logger.info({ orderId, provider: provider.name }, 'support question answered');
      return answer;
    } catch (err) {
      const pauseMs = pauseAfter(err, Date.now() - startedAt);
      provider.pausedUntil = Date.now() + pauseMs;
      logger.warn({ err, orderId, provider: provider.name, pauseMs }, 'the provider could not answer');
    }
  }
  return null;
}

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

  const result = (await answerFromModels(id, question, tools)) ?? (await answerFromTemplate(tools));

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
