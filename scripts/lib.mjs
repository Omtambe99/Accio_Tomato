// Shared by smoke.mjs and simulate.mjs. Both talk to a running server over HTTP only.
import { createHmac, randomUUID } from 'node:crypto';

export const BASE = (process.env.BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`).replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function call(method, path, { token, body, headers } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

export function sign(rawBody, { secret = SECRET, at = Math.floor(Date.now() / 1000) } = {}) {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${rawBody}`).digest('hex')}`;
}

export function sendPayment(order, { eventId = `evt_${randomUUID()}`, signature } = {}) {
  const raw = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  return call('POST', '/api/payments/webhook', { body: raw, headers: { 'X-Signature': signature?.(raw) ?? sign(raw) } });
}

export async function until(what, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}
