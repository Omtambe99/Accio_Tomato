import { idParams, validated } from '../../common/validate.js';
import { currentUser } from '../auth/auth.middleware.js';
import { isFinal, type TrackEvent } from './tracking.events.js';
import { follow } from './tracking.hub.js';

const KEEP_ALIVE_MS = 15_000;
/** A client this far behind is not reading. It can reconnect and start from a fresh snapshot. */
const MAX_BUFFERED_BYTES = 1_000_000;

/** GET /api/orders/:id/track. The stream ends after DELIVERED or CANCELLED. */
export const trackOrder = validated({ params: idParams }, async (req, res, { params }) => {
  let stop: (() => void) | undefined;
  let keepAlive: NodeJS.Timeout | undefined;
  res.on('close', () => {
    clearInterval(keepAlive);
    stop?.();
  });

  const send = (event: TrackEvent) => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
    }
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    if (isFinal(event.status)) res.end();
    else if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy();
  };

  stop = await follow(params.id, currentUser(req), send);
  // The client may have left, or the order may have ended, while `follow` was starting.
  if (res.writableEnded || res.destroyed) return stop();
  keepAlive = setInterval(() => res.write(': keep-alive\n\n'), KEEP_ALIVE_MS);
});
