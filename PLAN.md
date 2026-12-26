# Tomato Live: plan

Order dispatch and live tracking backend. One deployable, split into modules, with Postgres as the source of truth and Redis for anything high-frequency or ephemeral.

## Status

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Planning, scaffold, schema, M1 auth, eval hook, M2 orders and state machine | Built |
| 2 | M3 rider locations, M4 dispatch worker and offers | Planned |
| 3 | M5 tracking (SSE), M6 payment webhook | Planned |
| 4 | M7 AI support, simulator, race tests | Planned |
| 5 | Bonus: batching, surge-aware assignment | Planned |

Until stage 2 lands, `READY` orders enqueue a dispatch job that nothing consumes. Until stage 3 lands, no API call moves an order to `PAID`.

## Architecture

```
HTTP ── middlewares (rate limit, auth, validation) ── module routes ── module service ── Postgres
                                                                          │
                                                           after COMMIT   ├── Redis (geo, heartbeat, load mirror)
                                                                          └── BullMQ "dispatch" ── worker (stage 2)
```

| Module | Responsibility |
| --- | --- |
| `auth` | Register, login, me. JWT from the `Authorization` header or the `token` cookie. Role checks. |
| `eval` | `POST /api/eval/actors`, only when `ENABLE_EVAL_HOOKS=true`. |
| `orders` | Idempotent creation, reads, the state machine. The only module that writes `orders.status`. |
| `riders` | Redis location store: GEO index, heartbeats, load mirror. Stage 2 adds pings and the offers API. |
| `dispatch` | BullMQ queue. Stage 2 adds the worker: find the nearest rider, offer, 30 s timeout, next rider. |
| `payments` | Stage 3. Signed webhook, replay protection through `processed_webhooks`. |
| `tracking` | Stage 3. `GET /api/orders/:id/track` over SSE, fed by Redis pub/sub. |
| `support` | Stage 4. `POST /api/support/ask`: Gemini tool calls over real order data, deterministic fallback without a key. |
| `bonus` | Stage 5. Not a folder: batching and surge live in `dispatch`, rate limiting in `middlewares`. |

## Database schema

Defined in [`src/db/migrations/001_init.sql`](src/db/migrations/001_init.sql).

| Table | Purpose | Invariants the database enforces |
| --- | --- | --- |
| `users` | All four roles. Riders use `capacity` and `active_load`. | Unique email; `0 <= active_load <= capacity`; coordinates come in valid pairs |
| `orders` | Order, payment state, timestamps, `status_history` | Unique `idempotency_key`; `total >= 0`; only a paid order can be past `PLACED` (unless cancelled); `PICKED_UP` and `DELIVERED` need a rider |
| `dispatch_offers` | One row per offer made to a rider | At most one `ACCEPTED` and one `PENDING` offer per order (partial unique indexes) |
| `processed_webhooks` | Webhook event ids already handled | `event_id` primary key, so a replay cannot insert twice |

### Locking rules

1. Lock order is always `orders`, then `dispatch_offers`, then `users`. Every transaction follows it, so two of them cannot deadlock.
2. A status change takes `SELECT ... FOR UPDATE` on the order first, then decides. Concurrent changes run one after the other and the loser sees the new status.
3. Redis writes and queue jobs happen after `COMMIT`, never inside the transaction.

## Redis keys

| Key | Type | Content | Lifetime |
| --- | --- | --- | --- |
| `riders:geo` | GEO | member = rider id | Removed when the rider goes offline |
| `riders:heartbeat` | ZSET | member = rider id, score = last ping in ms | A score older than 60 s means offline |
| `rider:{id}` | HASH | `capacity`, `active_load` (mirror of Postgres) | Persistent |
| `ratelimit:{scope}:{caller}` | STRING | Requests in the current window | The window length |
| `bull:dispatch:*` | BullMQ | Dispatch jobs, job id `dispatch-{orderId}` | Managed by BullMQ |
| `order:{id}:events` | PUB/SUB | Status and location events (stage 3) | None |

A heartbeat ZSET is used instead of one expiring key per rider: a ping stays one pipelined round trip, and "who went silent" is a single range query.

`rider:{id}.active_load` is only a hint for picking candidates. Capacity is enforced by the `CHECK` constraint in Postgres.

## State machine

```
PLACED ──▶ ACCEPTED ──▶ READY ──▶ PICKED_UP ──▶ DELIVERED
   │           │           │
   └───────────┴───────────┴──▶ CANCELLED
```

| Transition | Who | Extra rule |
| --- | --- | --- |
| `PLACED → ACCEPTED` | restaurant, admin | Must be `PAID`, otherwise `409 PAYMENT_REQUIRED` |
| `ACCEPTED → ACCEPTED` | restaurant, admin | Returns 200 and changes nothing |
| `ACCEPTED → READY` | restaurant, admin | Enqueues dispatch after commit |
| `READY → PICKED_UP` | assigned rider, admin | Must have a rider, otherwise `409 RIDER_NOT_ASSIGNED` |
| `PICKED_UP → DELIVERED` | assigned rider, admin | Frees one unit of the rider's load |
| `PLACED, ACCEPTED, READY → CANCELLED` | customer, restaurant, admin | Cancels open offers and frees the rider's load |

Checks run in this order: order exists (404), caller takes part in it (403), the transition is legal (409), the caller's role may make it (403), then the extra rule (409).

## Edge-case matrix

| Case | Handling | Result |
| --- | --- | --- |
| Same `Idempotency-Key`, sequential or parallel | `INSERT ... ON CONFLICT DO NOTHING`, then read the winner | 201 once, then 200 with the same order |
| Two customers pick the same key | Stored as `{callerId}:{key}` | Two separate orders, and neither sees the other's |
| Same key, different body | The first order wins | 200 with the original order |
| Accepting an unpaid order | Rule plus `CHECK` constraint | `409 PAYMENT_REQUIRED` |
| Cancel after pickup or delivery | Rejected | `409 INVALID_TRANSITION` |
| Any other illegal jump | Rejected | `409 INVALID_STATE_TRANSITION` |
| Two parallel status changes | Row lock | One succeeds, the other gets a 409 |
| Cancel races with `READY` | Row lock; the worker rechecks the status | No dispatch for a cancelled order |
| Redis down when an order becomes `READY` | The status is committed and the failed enqueue is logged | Stage 2 adds a sweep that re-enqueues `READY` orders without a rider |
| Redis down when load is freed | Postgres is right, the mirror is stale | Corrected by the next sync for that rider |
| Rider accepts after 30 s | Offer row locked, `expires_at` checked (stage 2) | `409 OFFER_EXPIRED` |
| Two riders accept one order | Partial unique index (stage 2) | One succeeds |
| Rider silent for 60 s | Heartbeat score (stage 2) | Not offered orders |
| Forged or replayed webhook | HMAC, timestamp window, `processed_webhooks` (stage 3) | Rejected |
| Someone registers as `admin` | Only an existing admin may create one | `403 FORBIDDEN` |
| Malformed JSON, wrong types, negative total, half a coordinate | Zod and the body parser | 400 in the standard error format |

## Known limits

- There is no refund state. A paid order that is cancelled stays `PAID`.
- There is no menu, so an order's `total` comes from the client. The webhook (stage 3) must compare the paid amount with it.
- Access tokens cannot be revoked before they expire.
