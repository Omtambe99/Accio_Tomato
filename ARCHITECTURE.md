# Architecture

This document answers the walkthrough questions. [PLAN.md](PLAN.md) has the schema, the Redis keys and the edge-case matrix.

## 1. How do we prevent double assignment and capacity overflow?

Postgres decides. Redis and BullMQ only make it fast, so losing or repeating anything in them cannot produce a wrong assignment.

**Dispatch never runs in the HTTP request.** `POST /api/orders/:id/status` commits `READY`, then queues a BullMQ job. A worker in the same process picks the rider. The job id contains the order and the number of offers made so far, so queueing the same step twice does nothing.

**Accepting is one transaction with three row locks** ([offers.service.ts](src/modules/dispatch/offers.service.ts)):

1. Lock the order. It must be `READY` and have no rider.
2. Lock the offer. It must be `PENDING` and not expired.
3. Lock the rider. `active_load` must be below `capacity`.
4. Update all three and commit.

**Every transaction locks in the same order: `orders`, then `dispatch_offers`, then `users`.** Two transactions that take locks in the same order can wait for each other but cannot deadlock.

Locking the offer first looks natural, since the request names an offer, but it would deadlock with a cancellation:

| Accept (offer first) | Cancel |
| --- | --- |
| locks the offer | locks the order |
| waits for the order | waits for the offer, to cancel it |

A cancellation has to lock the order first, because a new offer could appear until it does. So accept reads the offer's `order_id` without a lock, locks the order, and only then locks and checks the offer.

**Offers claim a place.** Before offering, the worker locks the rider and counts accepted orders plus open offers. A rider with one free place gets one offer, even when many orders are dispatched at once.

**The database refuses what the code should never do:**

| Rule | Enforced by |
| --- | --- |
| One accepted offer per order | Partial unique index `uq_one_accepted_offer_per_order` |
| One open offer per order | Partial unique index `uq_one_pending_offer_per_order` |
| Load within capacity | `CHECK (active_load >= 0 AND active_load <= capacity)` |
| No progress without payment | `CHECK` on `orders` |

## 2. What happens when a rider accepts after the 30-second timeout?

The rider gets `409 OFFER_EXPIRED`, and the order goes to the next rider. Two independent things guarantee this.

**The deadline is in the row.** Accept compares `expires_at` with the database clock after it holds the lock, and once more in the `UPDATE` itself. A late accept fails even if the timeout job has not run yet.

**Accept and timeout compete for the same row.** The timeout is a delayed BullMQ job that runs `UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = ... AND status = 'PENDING'`.

| Who locks the offer first | Result |
| --- | --- |
| Accept, before the deadline | The offer becomes `ACCEPTED`. The timeout finds no `PENDING` row and does nothing. |
| Timeout | The offer becomes `EXPIRED` and dispatch is queued again. Accept then sees `EXPIRED` and returns 409. |
| Accept, after the deadline | Accept returns 409 and changes nothing. The timeout then expires the offer. |

The next search skips riders who missed or declined this order in the last 5 minutes. After that they may be asked again, so an order with only one rider nearby is not stranded.

**If a job is lost,** for example because the process died between the commit and the queue call, a sweep every 5 seconds expires overdue offers and queues `READY` orders that have no open offer.

## 3. How do location writes scale?

At 50,000 orders a day, order writes average less than one per second. Pings are the heavy part: 1,000 riders pinging every 5 seconds make 200 writes per second.

**A ping never touches Postgres.** It is one Redis pipeline ([riders.store.ts](src/modules/riders/riders.store.ts)):

| Command | Purpose |
| --- | --- |
| `GEOADD riders:geo` | Nearest-rider search |
| `HSET rider:meta:{id}` | Last known position |
| `SET rider:online:{id}` with a 60 s expiry | Online flag |
| `ZADD riders:heartbeat` | Finds silent riders with one range query |
| `SMEMBERS rider:active_orders:{id}` | Orders whose customers are watching |

Memory does not grow with the number of pings, because each one overwrites the last. If the rider has open orders, a second round trip reads their cached coordinates, computes the ETA and publishes it.

**Offline detection works twice.** A sweep every 5 seconds removes riders who have been silent for 60 seconds. It runs as one Lua script, so a rider who pings during the sweep stays. Dispatch also checks the heartbeat itself, so a silent rider gets no offer between two sweeps.

**Viewers share one Redis connection.** Each process has one subscriber connection. All SSE and WebSocket clients watching an order share one channel subscription, which ends with the last viewer. A new viewer is subscribed before the snapshot is read, so no change is lost in between.

**To grow further,** run more instances. Limits, queues and events already live in Redis, and all sweeps are safe to run in parallel. After that, split `riders:geo` by city.

## 4. How do the bonus features work?

**Batching two orders on one route** ([candidates.ts](src/modules/dispatch/candidates.ts)). Free riders always come first. A rider with an order can get another only if:

- the pickups are within 1.5 km of each other (or of the rider, once they have picked up), and
- the route through all drop-offs, visiting the nearest one next, is less than 2.5 km longer than the longest single trip.

Orders carried together share a `batch_group_id`. The trade-off is that an order can wait while a busy rider still has room but is heading elsewhere.

**Surge** ([surge.ts](src/modules/dispatch/surge.ts)). The score is waiting orders divided by free riders within 3 km. The search normally widens from 3 to 6, 12 and 25 km. With a score above 1 it starts at 6 km, because a free rider further away is better than none. The score is stored on the order as `surge_multiplier` (1.0 to 2.0) and does not change the price.

**Rate limiting** ([rateLimiter.ts](src/middlewares/rateLimiter.ts)). A token bucket in one Lua script, using the Redis clock, so all instances share one budget. The general limit is generous (6,000 a minute per user), while sign-in and AI support are strict. `/api/eval/*` and the payment webhook are not limited. If Redis is down, requests pass.

## 5. How does AI support stay truthful?

The model sees only what four tools return, and the tools read Postgres and Redis.

- `grounded_status`, `eta_seconds` and `delay_classification` come from the tools directly, never from the model.
- The tools are bound to an order the caller may see. An order id chosen by the model is ignored, so a question cannot make it read somebody else's order.
- The first turn must call a tool. An answer without tools, or one that names a status the order never had, is thrown away.
- Gemini answers first. If it fails, is out of quota or takes over 7 seconds, Groq tries with the same tools and rules. If that fails too, or no key is set, fixed sentences over the same tools answer instead.

This limits wrong wording but cannot rule it out, which is why clients should rely on the structured fields.

## 6. What do we give up?

- API, workers and tracking share one process. That is simple to deploy, but they scale together.
- Pub/sub does not store events. A client that reconnects gets a new snapshot, not the events it missed.
- Each ETA ignores other stops on a batched route.
- There are no refunds. A payment for a cancelled order is recorded and logged.
