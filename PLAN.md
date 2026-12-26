# Tomato Live: plan

Order dispatch and live tracking backend. One deployable, split into modules, with Postgres as the source of truth and Redis for anything high-frequency or ephemeral.

## Status

M1 to M7, the simulator and the bonus features (batching, surge, rate limiting) are built. [ARCHITECTURE.md](ARCHITECTURE.md) explains how they work.

## Architecture

```
HTTP ── middlewares (rate limit, auth, validation) ── module routes ── module service ── Postgres
                                                                          │
                                                           after COMMIT   ├── Redis (geo, heartbeat, load mirror)
                                                                          └── BullMQ ── dispatch and offer-timeout workers (same process)
```

| Module | Responsibility |
| --- | --- |
| `auth` | Register, login, me. JWT from the `Authorization` header or the `token` cookie. Role checks. |
| `eval` | `POST /api/eval/actors`, only when `ENABLE_EVAL_HOOKS=true`. |
| `orders` | Idempotent creation, reads, the state machine. The only module that writes `orders.status`. |
| `riders` | Location pings, offers API and the Redis store: GEO index, heartbeats, load mirror. |
| `dispatch` | Workers: find the nearest rider, offer, 30 s timeout, next rider. A sweep every 5 s repairs lost jobs. |
| `payments` | Signed webhook, applied once per event id through `processed_webhooks`. |
| `tracking` | `GET /api/orders/:id/track` over SSE and `/ws` over WebSocket, sharing one Redis subscriber. |
| `support` | `POST /api/support/ask`: Gemini tool calls over real order data, deterministic fallback without a key. |
| `bonus` | Not a folder: batching and surge live in `dispatch`, rate limiting in `middlewares`. |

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
| `rider:meta:{id}` | HASH | Last position, `capacity`, `active_load` (mirror of Postgres) | Persistent |
| `rider:online:{id}` | STRING | Set by each ping | 60 s |
| `rider:active_orders:{id}` | SET | Open order ids, so a ping needs no Postgres | Rewritten on change |
| `order:cache:{id}` | STRING | Order fields a ping needs for the ETA | 24 h |
| `orders:waiting:geo` | GEO | `READY` orders without a rider, for surge | Removed on assignment |
| `ratelimit:{scope}:{caller}` | HASH | Token bucket | 60 s |
| `bull:dispatch-queue:*`, `bull:offer-timeout-queue:*` | BullMQ | Jobs, one id per dispatch step or offer | Managed by BullMQ |
| `order:track:{id}` | PUB/SUB | Status and location events | None |

A heartbeat ZSET is used instead of one expiring key per rider: a ping stays one pipelined round trip, and "who went silent" is a single range query.

`rider:meta:{id}.active_load` is only a hint for picking candidates. Capacity is enforced by the `CHECK` constraint in Postgres.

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
| Same `Idempotency-Key`, sequential or parallel | `INSERT ... ON CONFLICT DO NOTHING`, then read the winner | 201 once, then 200 with the same order and `Idempotency-Replayed: true` |
| Two customers pick the same key | Stored as `{callerId}:{key}` | Two separate orders, and neither sees the other's |
| Same key, different body | A hash of the first request is stored and compared | `422 IDEMPOTENCY_KEY_REUSED` |
| Connection lost while an order is saved | With a key the insert is tried again; without one the caller decides | 200 or 201, or `503` |
| Deadlock or conflict in Postgres | The transaction runs again, up to 4 times with growing random pauses | The normal answer |
| Postgres is down at start | Tries again for up to about half a minute; a wrong password stops the process at once | The app starts when Postgres does |
| Text that Postgres cannot store, such as a null character | Database error class 22 becomes a client error | `400 VALIDATION_ERROR` |
| Accepting an unpaid order | Rule plus `CHECK` constraint | `409 PAYMENT_REQUIRED` |
| Cancel after pickup or delivery | Rejected | `409 INVALID_TRANSITION` |
| Any other illegal jump | Rejected | `409 INVALID_STATE_TRANSITION` |
| Two parallel status changes | Row lock | One succeeds, the other gets a 409 |
| Cancel races with `READY` | Row lock; the worker rechecks the status | No dispatch for a cancelled order |
| Redis down when an order becomes `READY` | The status is committed and the failed enqueue is logged | A sweep re-enqueues `READY` orders without a rider |
| Redis down when load is freed | Postgres is right, the mirror is stale | Corrected by the next sync for that rider |
| Rider accepts after 30 s | Offer row locked, `expires_at` checked | `409 OFFER_EXPIRED` |
| Two riders accept one order | Partial unique index | One succeeds |
| Rider silent for 60 s | Heartbeat score | Not offered orders |
| Forged or replayed webhook | HMAC, timestamp window, `processed_webhooks` | Forged or old: 401. Repeated event id: 200, nothing changes |
| Someone registers as `admin` | Only an existing admin may create one | `403 FORBIDDEN` |
| Malformed JSON, wrong types, negative total, half a coordinate | Zod and the body parser | 400 in the standard error format |

## Dispatch rules

- Search radius: 3, 6, 12, then 25 km. Under surge (more waiting orders than free riders) it starts at 6 km.
- Free riders come first. A rider with orders gets another only if the pickups are within 1.5 km and the detour is under 2.5 km, so an order can wait while a busy rider still has room.
- An open offer already claims a place, so a rider is never offered more than they can carry.
- A rider who declines or misses an offer is skipped for that order for 5 minutes.

## Known limits

- There is no refund state. A paid order that is cancelled stays `PAID`.
- There is no menu, so an order's `total` comes from the client. The webhook must compare the paid amount with it.
- Access tokens cannot be revoked before they expire.
