# Architecture

This document has the overall design, the data model, the answers to the walkthrough questions and the trade-offs. [PLAN.md](PLAN.md) has the Redis keys and the edge-case matrix.

## Overview

```mermaid
flowchart LR
  C[Customer] & R[Restaurant] & D[Rider] & P[Payment provider] --> API[Express API]
  API -->|orders, offers, payments| PG[(PostgreSQL)]
  API -->|pings: GEO and heartbeats| RD[(Redis)]
  API -->|order is READY| Q[[BullMQ]]
  Q --> W[Dispatch and timeout workers]
  W -->|offers| PG
  W -->|nearest online riders| RD
  RD -->|pub/sub| T[SSE and WebSocket]
  T --> C
```

Postgres is the source of truth. Redis holds what is written often or can be rebuilt: positions, queues, rate limits and events.

## Data model

```mermaid
erDiagram
  users ||--o{ orders : "places, cooks or carries"
  users ||--o{ dispatch_offers : "is offered"
  orders ||--o{ dispatch_offers : "is offered to riders"
  orders ||--o{ processed_webhooks : "is paid by"
  users {
    uuid id PK
    text email UK
    text role "customer, restaurant, rider, admin"
    int capacity
    int active_load "0 to capacity"
    float lat
    float lng
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "empty until assigned"
    text status "PLACED to DELIVERED, or CANCELLED"
    text payment_status "PENDING, PAID, FAILED"
    numeric total
    jsonb items
    text idempotency_key UK
    numeric surge_multiplier
    uuid batch_group_id
    jsonb status_history
  }
  dispatch_offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING, ACCEPTED, EXPIRED, DECLINED, CANCELLED"
    timestamptz expires_at
    int attempt_number
  }
  processed_webhooks {
    text event_id PK
    uuid order_id FK
    jsonb payload
  }
```

The full definition, with every constraint and index, is in [src/db/migrations](src/db/migrations). Each order also stores a timestamp for every status, which the delay classifier reads.

## 1. How do we prevent double assignment and capacity overflow?

Postgres decides. Redis and BullMQ only make it fast, so losing or repeating anything in them cannot produce a wrong assignment.

**Dispatch never runs in the request that changes the order.** `POST /api/orders/:id/status` commits `READY`, queues a BullMQ job and answers. A separate worker picks the rider. The job id contains the order and the number of offers made so far, so queueing the same step twice does nothing.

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

## 6. How does it handle a sudden spike?

```mermaid
flowchart LR
  U[Clients] --> E[Edge or load balancer]
  E --> W1[Web 1] & W2[Web 2] & W3[Web n]
  W1 & W2 & W3 -->|pooled connections| PG[(PostgreSQL)]
  W1 & W2 & W3 -->|pings, limits, events| R[(Redis)]
  W1 & W2 & W3 -->|READY orders| Q[[BullMQ]]
  Q --> D1[Worker 1] & D2[Worker n]
  D1 & D2 --> PG & R
```

The web servers and workers hold no state, so each can be added separately: web servers for more requests, workers for more dispatches. The queue sits between them. When 1,000 orders become `READY` at once, the requests finish and the workers catch up.

**What a spike would break first, and what stops it:**

| Risk | Protection |
| --- | --- |
| More new connections than the server can queue | A listen queue of 4,096 instead of Node's 511. The operating system can set a lower limit |
| Every new web server opens its own database connections until Postgres is full | A small pool per server, going through a transaction pooler. Migrations use the direct address |
| Requests pile up until all of them time out | Above 1,000 waiting requests (`MAX_DB_QUEUE`), new orders and reads get `503` with `Retry-After`. Payments, status changes and offers still go through, so running orders finish |
| Many servers start together and wait for one migration lock | The lock is taken only when a migration is pending |
| All orders want the same nearest riders | A 2-second claim in Redis sends parallel dispatches to different riders. Row locks still decide |
| Every dispatch loads hundreds of riders | Riders are read in groups, nearest first. The surge score is shared for 2 seconds |
| Orders without a rider all retry at the same moment | Retries every 1 to 4 seconds, with a random part |
| Tracking connections use up all file descriptors | At most 5,000 per server (`MAX_STREAMS`), then `503`. Clients that stop reading are disconnected |
| One stuck query holds its locks | Postgres ends statements and idle transactions after 15 seconds |
| Redis is slow or down | Redis calls give up after 2 seconds. Rate limits let requests through, and a sweep queues missed orders later |

**Measured** on one laptop that also ran the test client, Postgres and Redis, with one web server and one worker (`npm run spike`): 1,000 orders placed at once took about 2 seconds, and 1,000 payments about 1 second. When all 1,000 became `READY` together with 500 riders online, 95% had an offer within about 6 seconds. No order was assigned twice.

**Next steps for a real launch,** in the order they would be needed:

1. More worker instances, then more web servers in more than one zone.
2. Redis with a replica and automatic failover. It is the only copy of the job queue, although the sweep can rebuild that from Postgres.
3. Read replicas for order history and support questions. Dispatch must stay on the primary.
4. One Redis location index and one dispatch queue per city, so a spike in one city cannot slow down another.
5. Old orders in monthly partitions, so the active tables stay small.
6. Alerts on queue length, time from `READY` to the first offer, 503 responses and failed payments.

## 7. How does dispatch run on a host that pauses idle servers?

The live app runs on Vercel, which pauses a server when it has no open requests. An always-on worker would avoid that, but it would use up the free plans of Vercel and Neon in about 17 days a month. So the live app starts its worker on demand ([worker.ondemand.ts](src/modules/dispatch/worker.ondemand.ts)):

1. When a dispatch job is queued and no worker runs, the app calls its own protected route. That request stays open and runs the BullMQ workers.
2. A lease in Redis, renewed every 2 seconds, makes sure that only one worker runs.
3. The worker stops 15 seconds after the last work. It also stops when no rider is online and no offer is open, because then nothing can happen.
4. After 4 minutes it hands over to a new request, before the host would end it.
5. Pings and offer polls start it again if orders are still waiting.

The queue, the locks and the 30-second timeout are the same in every mode.

## 8. How are failures retried?

One helper ([retry.ts](src/common/retry.ts)) does all retries inside a request: exponential backoff, a random part, and a maximum number of attempts. Each caller decides which errors are worth another try.

| Failure | What happens |
| --- | --- |
| Deadlock or serialization conflict | Postgres rolled the transaction back, so it runs again, up to 4 times |
| Connection lost before `COMMIT` | The same |
| Connection lost during `COMMIT` | Never repeated, because the change may be saved. The caller gets `503` |
| Connection lost while placing an order | Repeated only if the request has an `Idempotency-Key`, which makes a second insert harmless |
| No free database connection | Not repeated, because that adds load. The caller gets `503` with `Retry-After` |
| Wrong input, missing rows, broken rules | Never repeated. The caller gets a 4xx |
| AI provider overloaded | One more try, then the next provider |
| AI provider out of quota, or its key is wrong | Skipped for as long as it asks (or a minute), or for 10 minutes |
| Queue job fails | BullMQ tries 5 times with backoff, then the 5-second sweep queues it again |

An `Idempotency-Key` is stored with a hash of the request. The same request gets the first order back. A different request with the same key gets `422`, so a client bug cannot silently lose an order.

## 9. Trade-offs

- The API and the tracking gateway share one process, so they scale together.
- Pub/sub does not store events. A client that reconnects gets a new snapshot, not the events it missed.
- Each ETA ignores other stops on a batched route.
- There are no refunds. A payment for a cancelled order is recorded and logged.
