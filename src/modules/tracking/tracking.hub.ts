import { logger } from '../../common/logger.js';
import { redisSub } from '../../config/redis.js';
import type { AuthUser } from '../auth/token.js';
import { loadOrderFor } from '../orders/orders.service.js';
import { buildTrackEvent, riderPositionFor, trackChannel, type TrackEvent } from './tracking.events.js';

type Listener = (event: TrackEvent) => void;
type Channel = { listeners: Set<Listener>; ready: Promise<unknown> };

/** All viewers of all orders share one Redis connection. */
const channels = new Map<string, Channel>();

redisSub.on('message', (name: string, message: string) => {
  const channel = channels.get(name);
  if (!channel) return;
  const event = JSON.parse(message) as TrackEvent;
  for (const listener of [...channel.listeners]) listener(event);
});

async function listen(orderId: string, listener: Listener): Promise<() => void> {
  const name = trackChannel(orderId);
  const channel = channels.get(name) ?? { listeners: new Set<Listener>(), ready: redisSub.subscribe(name) };
  channels.set(name, channel);
  channel.listeners.add(listener);
  const stop = () => {
    const removed = channel.listeners.delete(listener);
    if (!removed || channel.listeners.size > 0) return;
    channels.delete(name);
    redisSub.unsubscribe(name).catch((err: unknown) => logger.warn({ err, name }, 'unsubscribe failed'));
  };
  try {
    await channel.ready;
  } catch (err) {
    stop();
    throw err;
  }
  return stop;
}

/**
 * Sends the current state of an order, then every later change, until the returned function is called.
 * Throws the usual errors when `user` may not see the order.
 */
export async function follow(orderId: string, user: AuthUser, send: Listener): Promise<() => void> {
  // Subscribing before reading means no change can fall between the snapshot and the first event.
  const early: TrackEvent[] = [];
  let live = false;
  const stop = await listen(orderId, (event) => {
    if (live) send(event);
    else early.push(event);
  });
  try {
    const readAt = new Date().toISOString();
    const order = await loadOrderFor(orderId, user);
    send(buildTrackEvent('snapshot', order, await riderPositionFor(order)));
    live = true;
    // Anything published before the read is already part of the snapshot.
    for (const event of early) if (event.updated_at >= readAt) send(event);
    return stop;
  } catch (err) {
    stop();
    throw err;
  }
}
