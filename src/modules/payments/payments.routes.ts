import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { AppError, UnauthorizedError, ValidationError } from '../../common/errors.js';
import { env } from '../../config/env.js';
import { paymentEventSchema, webhookSchema } from './payments.schema.js';
import { processWebhook } from './payments.service.js';

/** `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` */
export function verifySignature(header: string | undefined, rawBody: Buffer, nowMs = Date.now()): void {
  const parts = new Map((header ?? '').split(',').map((part) => part.trim().split('=', 2) as [string, string]));
  const timestamp = parts.get('t') ?? '';
  const signature = parts.get('v1') ?? '';
  if (!/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(signature)) {
    throw new UnauthorizedError('X-Signature is missing or malformed', 'INVALID_SIGNATURE');
  }
  const expected = createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET).update(`${timestamp}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    throw new UnauthorizedError('X-Signature does not match the body', 'INVALID_SIGNATURE');
  }
  // Checked last, so only the holder of the secret learns that a timestamp is too old.
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > env.WEBHOOK_TOLERANCE_SEC) {
    throw new UnauthorizedError('The signature timestamp is outside the accepted window', 'REPLAY_TIMESTAMP_EXPIRED');
  }
}

function parseBody(rawBody: Buffer) {
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
  }
  const envelope = webhookSchema.safeParse(json);
  const event = envelope.success && envelope.data.type.startsWith('payment.') ? paymentEventSchema.safeParse(json) : envelope;
  if (!event.success) {
    throw new ValidationError(
      event.error.issues.map((i) => ({ in: 'body', path: i.path.join('.'), message: i.message })),
    );
  }
  return event.data;
}

/** Mount this before `express.json()`: the signature covers the exact bytes that were sent. */
export function paymentsRouter(): Router {
  const router = Router();
  router.post('/webhook', express.raw({ type: () => true, limit: '100kb' }), async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    verifySignature(req.get('x-signature'), rawBody);
    res.json(await processWebhook(parseBody(rawBody)));
  });
  return router;
}
