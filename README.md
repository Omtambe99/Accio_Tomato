# Tomato Live

Order dispatch and live tracking backend. When food is ready, the nearest free rider gets the order within seconds, no order goes to two riders, and customers watch the rider move with a live ETA.

**Live:** https://tomato-live-sage.vercel.app ([API docs](https://tomato-live-sage.vercel.app/docs/))

Node.js, TypeScript, Express, PostgreSQL 16, Redis 7 and BullMQ. [ARCHITECTURE.md](ARCHITECTURE.md) explains how the hard parts work. [PLAN.md](PLAN.md) has the schema and the edge cases.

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

The API, the workers and the tracking gateway are one deployable.

## Feature status

| Area | Status | Where |
| --- | --- | --- |
| M1 Auth, roles, validation, one error format | Done | `src/modules/auth`, `src/common` |
| M2 Order state machine, idempotent creation | Done | `src/modules/orders` |
| M3 Rider locations, offline after 60 seconds | Done | `src/modules/riders` |
| M4 Dispatch with 30-second offers, safe under parallel load | Done | `src/modules/dispatch` |
| M5 Live tracking with an ETA (SSE and WebSocket) | Done | `src/modules/tracking` |
| M6 Signed payment webhook | Done. A repeated event returns 200 and changes nothing; forged and old ones get 401 | `src/modules/payments` |
| M7 AI support with tool calls, delay reasons | Done. Gemini, then Groq, then templates | `src/modules/support` |
| G1 Race tests, G2 simulator | Done | `tests/dispatch-races.test.ts`, `scripts/simulate.ts` |
| Bonus: batching, surge, rate limiting | Done. The live app limits sign-in and support questions only | `src/modules/dispatch`, `src/middlewares` |
| Refunds, menus, restaurant opening hours | Not built | |

## Test logins

These accounts exist on the live app. The password for all three is `tomato-demo-2026`.

| Role | Email |
| --- | --- |
| Customer | `customer@tomato.example` |
| Restaurant | `restaurant@tomato.example` |
| Rider (carries 2 orders) | `rider@tomato.example` |

They are public and have no admin rights. On your own server, `npm run seed:demo` creates them. `POST /api/eval/actors` creates as many fresh test users as you need, with tokens.

```sh
curl -X POST https://tomato-live-sage.vercel.app/api/auth/login -H "Content-Type: application/json" \
  -d '{"email":"customer@tomato.example","password":"tomato-demo-2026"}'
```

## Run it

With Docker:

```sh
docker compose up --build
```

Without it, you need Node.js 20.19 or newer (22 recommended):

```sh
npm install
cp .env.example .env
npm run infra:docker     # Postgres and Redis in Docker, or on Windows without Docker: npm run infra:local
npm run dev              # applies migrations, then listens on http://localhost:3000
```

`infra:local` downloads portable copies of Postgres 16 and Redis 7 into `.local/`. Stop them with `npm run infra:local stop`.

API docs are at `/docs`, and the OpenAPI document is at `/openapi.json`.

## API

| Method and path | Who | What it does |
| --- | --- | --- |
| `POST /api/auth/register`, `POST /api/auth/login` | anyone | Returns a JWT and sets the `token` cookie |
| `GET /api/auth/me` | any user | The current user |
| `POST /api/orders` | customer, admin | Places an order. Sending the same request with the same `Idempotency-Key` returns the first order; a different request with that key gets `422` |
| `GET /api/orders/:id` | people on the order, admin | The order with its ETA and history |
| `POST /api/orders/:id/status` | depends on the step | Body `{"status":"READY"}`. Only legal moves work |
| `GET /api/orders/:id/track` | people on the order, admin | Live events (SSE) |
| `POST /api/riders/:id/location` | that rider, admin | Body `{"lat","lng"}`, every 5 seconds |
| `GET /api/riders/:id/offers` | that rider, admin | `{"offers":[{"offer_id","order_id","expires_at"}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider, admin | Takes the order |
| `POST /api/riders/:id/offers/:offerId/decline` | that rider, admin | Passes it on at once |
| `POST /api/payments/webhook` | signed by the provider | Marks the order as paid and accepts it |
| `POST /api/support/ask` | customer, admin | Body `{"order_id","question"}` |
| `POST /api/eval/actors` | anyone, if enabled | Creates test users with tokens |
| `GET /health` | anyone | Postgres and Redis connectivity |

Send the token as `Authorization: Bearer <jwt>`. Errors always look like `{ "error": { "code", "message", "details" } }`.

An order moves `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. It can be cancelled until it is picked up.

### Payment webhook

```
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":250}}
```

| Case | Response |
| --- | --- |
| Forged, altered or missing signature | `401 INVALID_SIGNATURE` |
| Timestamp more than 300 seconds away | `401 REPLAY_TIMESTAMP_EXPIRED` |
| Event id handled before | 200 with `{"status":"ignored_duplicate","idempotent":true}`; nothing changes |
| Amount differs from the order total | `422 AMOUNT_MISMATCH` |

### Live tracking

- **SSE:** `GET /api/orders/:id/track`, with a Bearer token or `?token=<jwt>` for browser `EventSource`.
- **WebSocket:** connect to `/ws?token=<jwt>` and send `{"action":"subscribe","order_id":"<uuid>"}`. Adding `&order_id=<uuid>` to the URL subscribes at once.

Both send a `snapshot` first, then `status`, `rider_assigned` and `location` events:

```json
{"type":"location","order_id":"…","status":"PICKED_UP","rider_id":"…","rider_location":{"lat":12.97,"lng":77.59},"distance_meters":1200,"eta_seconds":173,"updated_at":"…"}
```

The SSE stream closes after `DELIVERED` or `CANCELLED`. `EventSource` reconnects by itself, so call `close()` when you see one of them.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL`, `REDIS_URL` | required | Connection strings. `rediss://` works for TLS |
| `JWT_SECRET` | required | At least 32 characters. The example value is refused when `NODE_ENV=production` |
| `PORT` | `3000` | |
| `ENABLE_EVAL_HOOKS` | `false` (`true` in `.env.example`) | Turns on `POST /api/eval/actors`, which hands out tokens without a login. Test deployments only |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Public test value. Change it if real payments are involved |
| `WEBHOOK_TOLERANCE_SEC` | `300` | Accepted age of a signature |
| `OFFER_TIMEOUT_MS` | `30000` | How long a rider has to accept |
| `RUN_WORKERS` | `true` | `false` when `npm run start:worker` runs dispatch in its own process. `on-demand` runs it only while there is work |
| `PUBLIC_URL` | none | The app's own address. Needed for `on-demand`, because the app calls itself |
| `DATABASE_URL_UNPOOLED` | none | Direct address for migrations, when `DATABASE_URL` goes through a transaction pooler |
| `MAX_DB_QUEUE` | `1000` | Waiting requests above which new orders get a `503` |
| `MAX_STREAMS` | `5000` | Live tracking connections per server |
| `DISPATCH_CONCURRENCY` | `10` | Orders dispatched at the same time per instance |
| `RATE_LIMIT_MAX_PER_MIN` | `6000` | Per user. `0` turns a limit off |
| `RATE_LIMIT_AUTH_PER_MIN` | `60` | Per IP address, for register and login |
| `RATE_LIMIT_SUPPORT_PER_MIN` | `20` | Per user, for support questions |
| `TRUST_PROXY` | `0` | Number of proxies in front of the app. Usually `1` on a hosting platform |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | none, `gemini-3.5-flash-lite` | First AI provider for support answers. A key in the system environment counts too |
| `GROQ_API_KEY`, `GROQ_MODEL` | none, `openai/gpt-oss-120b` | Second provider, used when Gemini fails or is out of quota. Without either, answers come from templates over the same data |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | none | For `npm run seed:admin`, which creates the first admin |
| `JWT_EXPIRES_IN_SECONDS`, `DB_POOL_MAX`, `LOG_LEVEL` | `604800`, `20`, `info` | |

## Test it

| Command | What it does |
| --- | --- |
| `npm test` | Integration and race tests on real Postgres and Redis (database `tomato_test`, Redis index 15) |
| `npm run smoke` | One order end to end on a running server, with a real 30-second timeout |
| `npm run spike` | 1,000 orders at once with 500 riders. For a local server |
| `npm run simulate` | 100 moving riders and 300 orders in 2 minutes, then checks the result in Postgres |

The simulator takes `-- --orders 300 --riders 100 --seconds 120`. For a deployed server, set `BASE_URL`, and set `DATABASE_URL` to its database to include the Postgres checks. Variables set in the shell win over `.env`:

```sh
BASE_URL=https://your-app.example.com npm run simulate
```

Every push also runs the tests, starts the whole stack with Docker Compose, and runs the smoke test and a spike against it ([workflow](.github/workflows/ci.yml)).

Once a day, [another workflow](.github/workflows/live-check.yml) runs the smoke test against the live app.

## Deploy it

### Vercel (the live deployment)

[vercel.json](vercel.json) runs the `Dockerfile` as a web server in Singapore. Vercel pauses an idle server, and an always-on worker would use up the free plans of Vercel and Neon in about 17 days a month. So dispatch runs on demand: the first `READY` order starts it, and it stops about 15 seconds after the last work. [ARCHITECTURE.md](ARCHITECTURE.md) explains how.

1. Create a project, then add Neon (Postgres) and Upstash (Redis) from the Vercel Marketplace, both in `sin1`. They set `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `REDIS_URL`.
2. Set `PORT=3000`, `RUN_WORKERS=on-demand`, `PUBLIC_URL` (the production address), `ENABLE_EVAL_HOOKS=true`, `TRUST_PROXY=1` and a random `JWT_SECRET`.
3. Run `vercel deploy --prod`, then `BASE_URL=<address> npm run seed:demo`.

The live app sets `RATE_LIMIT_MAX_PER_MIN=0` to save Redis commands on Upstash's free plan. Sign-in and support questions are still limited. Vercel closes SSE and WebSocket connections at its maximum duration, so clients must reconnect.

### Any other container host

The app is one container that also runs the workers, so it must stay running. On a host that stops idle containers, use `RUN_WORKERS=on-demand`.

1. Create a PostgreSQL 16 database (for example on Neon, Render or Railway) and a Redis 7 instance.
2. Create a web service from this repository's `Dockerfile` on Render, Railway or Fly.io.
3. Set `DATABASE_URL`, `REDIS_URL`, a random `JWT_SECRET`, `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` and `TRUST_PROXY=1`. Add `GEMINI_API_KEY` and `GROQ_API_KEY` if you have them.
4. Use `/health` as the health check path. Migrations run at startup.
5. Run the simulator against the public address.

Check two things about Redis:

- **Eviction policy:** it must be `noeviction`. Otherwise a full Redis drops queued jobs.
- **Billing per command:** BullMQ polls even when idle. Upstash [recommends a fixed plan](https://upstash.com/docs/redis/integrations/bullmq) for it.

## AI usage log

| Part | Who did it |
| --- | --- |
| Tech stack, module layout, schema, endpoint contracts, state machine rules, dispatch and webhook design | Specified by the repository owner in three long written prompts |
| Code, SQL, tests, scripts, start page and documentation | Written by Claude (Anthropic), working in Claude Code on the owner's computer, from those prompts |
| Changes to the design found while building, such as locking the order before the offer to avoid a deadlock | Proposed and made by Claude, reported to the owner |
| Running the tests, load simulations and deployment | Claude, with accounts and approvals from the owner |
| Choice of host, AI providers, free plans and what to publish | The repository owner |

At run time, the app itself uses Gemini and Groq for `POST /api/support/ask` only. They phrase answers from tool results. They never write to the database, and the status, ETA and delay fields never come from them.
