// Shared by smoke.ts and simulate.ts. Both talk to a running server over HTTP.
import { createHmac, randomUUID } from 'node:crypto';

export const BASE = (process.env.BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`).replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

export type Actor = { id: string; token: string };
export type Spot = { lat: number; lng: number };
// The scripts check responses at run time, so typing every body would add nothing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Reply = { status: number; body: any };
type CallOptions = { token?: string; body?: object | string; headers?: Record<string, string> };

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Tries again when the connection is refused, as an app on a phone would. Windows accepts only about
 * 200 waiting connections whatever the server asks for, so a local spike reaches that limit first.
 */
export const refused = { count: 0 };
async function connect(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      const code = err instanceof Error ? (err.cause as { code?: string } | undefined)?.code : undefined;
      if (code !== 'ECONNREFUSED' || attempt === 6) throw err;
      refused.count++;
      await sleep(50 * 2 ** attempt * Math.random());
    }
  }
}

export async function call(method: string, path: string, { token, body, headers }: CallOptions = {}): Promise<Reply> {
  const res = await connect(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === 'object' ? JSON.stringify(body) : body,
  });
  return { status: res.status, body: await res.json() };
}

export function sign(rawBody: string, { secret = SECRET, at = Math.floor(Date.now() / 1000) } = {}): string {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${rawBody}`).digest('hex')}`;
}

type PaymentOptions = { eventId?: string; signature?: (rawBody: string) => string };

export function sendPayment(
  order: { id: string; total: number },
  { eventId = `evt_${randomUUID()}`, signature = sign }: PaymentOptions = {},
): Promise<Reply> {
  const raw = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  return call('POST', '/api/payments/webhook', { body: raw, headers: { 'X-Signature': signature(raw) } });
}

export async function until(what: string, check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

export type TrackEvent = { type: string; status: string; eta_seconds: number | null; rider_location: Spot | null };

/** Collects an order's tracking events in the background. `done` resolves when the server ends the stream. */
export async function track(orderId: string, token: string) {
  const res = await fetch(`${BASE}/api/orders/${orderId}/track?token=${token}`);
  if (!res.ok || !res.body) throw new Error(`track: ${res.status}`);
  const stream = res.body;
  const events: TrackEvent[] = [];
  const done = (async () => {
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of stream) {
      text += decoder.decode(chunk as Uint8Array, { stream: true });
      const blocks = text.split('\n\n');
      text = blocks.pop() ?? '';
      for (const block of blocks) {
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data) events.push(JSON.parse(data) as TrackEvent);
      }
    }
  })();
  return { events, done, contentType: res.headers.get('content-type') };
}
