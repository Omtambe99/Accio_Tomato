import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { AppError, ValidationError } from '../../common/errors.js';
import { logger } from '../../common/logger.js';
import { type AuthUser, verifyToken } from '../auth/token.js';
import { isFinal } from './tracking.events.js';
import { follow } from './tracking.hub.js';

const PATH = '/ws';
const PING_MS = 30_000;
const MAX_ORDERS_PER_SOCKET = 50;
const MAX_BUFFERED_BYTES = 1_000_000;

const messageSchema = z.object({ action: z.enum(['subscribe', 'unsubscribe']), order_id: z.guid() });

function parseMessage(raw: string): z.output<typeof messageSchema> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // Falls through to the validation error below.
  }
  const result = messageSchema.safeParse(json);
  if (result.success) return result.data;
  throw new ValidationError([], 'Send { "action": "subscribe" | "unsubscribe", "order_id": "<uuid>" }');
}

/** Reads the token from the header or `?token=`. Cookies are ignored: any website could send those. */
function authenticate(req: IncomingMessage, url: URL): AuthUser {
  const header = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  return verifyToken(header ?? url.searchParams.get('token') ?? '');
}

function handleSocket(socket: WebSocket, user: AuthUser, firstOrder: string | null): void {
  /** Order id to its stop function, or null while the subscription is starting. */
  const following = new Map<string, (() => void) | null>();

  const send = (data: object) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    // A client that does not read would make messages pile up in memory. It can connect again.
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return socket.terminate();
    socket.send(JSON.stringify(data));
  };
  const unsubscribe = (id: string) => {
    following.get(id)?.();
    following.delete(id);
  };

  const subscribe = async (id: string) => {
    if (following.has(id)) return;
    if (following.size >= MAX_ORDERS_PER_SOCKET) {
      throw new AppError(400, 'TOO_MANY_SUBSCRIPTIONS', `At most ${MAX_ORDERS_PER_SOCKET} orders per connection`);
    }
    following.set(id, null);
    try {
      const stop = await follow(id, user, (event) => {
        if (!following.has(id)) return;
        send(event);
        if (isFinal(event.status)) unsubscribe(id);
      });
      // Gone already if the order ended, or the client left, while `follow` was starting.
      if (following.has(id)) following.set(id, stop);
      else stop();
    } catch (err) {
      following.delete(id);
      throw err;
    }
  };

  const handle = async (raw: string) => {
    try {
      const { action, order_id } = parseMessage(raw);
      if (action === 'subscribe') await subscribe(order_id);
      else unsubscribe(order_id);
    } catch (err) {
      if (!(err instanceof AppError)) logger.error({ err }, 'websocket message failed');
      const error = err instanceof AppError ? err : new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
      send({ type: 'error', ...error.toBody() });
    }
  };

  let alive = true;
  const ping = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    socket.ping();
  }, PING_MS);
  socket.on('pong', () => {
    alive = true;
  });
  socket.on('error', (err) => logger.warn({ err }, 'websocket error'));
  socket.on('message', (data) => void handle(String(data)));
  socket.on('close', () => {
    clearInterval(ping);
    for (const id of [...following.keys()]) unsubscribe(id);
  });
  if (firstOrder) void handle(JSON.stringify({ action: 'subscribe', order_id: firstOrder }));
}

/** Serves the same events as the SSE route on `/ws`. Returns a function that disconnects everyone. */
export function attachWebSocket(server: Server): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== PATH) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const user = authenticate(req, url);
      wss.handleUpgrade(req, socket, head, (ws) => handleSocket(ws, user, url.searchParams.get('order_id')));
    } catch {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
  });
  return () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  };
}
