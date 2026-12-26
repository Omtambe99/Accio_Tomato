# Tomato Live

Order dispatch and live tracking backend: Node.js, TypeScript, Express, PostgreSQL 16, Redis 7 and BullMQ.

[PLAN.md](PLAN.md) has the design, the schema, the locking rules and the edge cases.

## Run it

You need Node.js 20.19 or newer (22 recommended).

```sh
npm install
cp .env.example .env
npm run infra:docker     # Postgres and Redis in Docker
npm run dev              # applies migrations, then listens on http://localhost:3000
```

On Windows without Docker, replace `infra:docker` with `npm run infra:local`. It downloads portable copies of Postgres 16 and Redis 7 into `.local/` and starts them on the same ports. Stop them with `npm run infra:local stop`.

To run everything in containers, use `docker compose up --build`.

API docs are at `/docs`, and the OpenAPI document is at `/openapi.json`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run build`, `npm start` | Compile to `dist/` and run it |
| `npm test` | Run the tests against real Postgres and Redis (database `tomato_test`, Redis index 15) |
| `npm run smoke` | Check a running server end to end (35 s, includes a real offer timeout) |
| `npm run simulate` | 100 moving riders and 300 orders in 2 minutes against a running server |
| `npm run migrate` | Apply migrations without starting the server |
| `npm run seed:admin` | Create the first admin from `ADMIN_EMAIL` and `ADMIN_PASSWORD` |

## Live tracking

- **SSE:** `GET /api/orders/:id/track`, with a Bearer token or `?token=<jwt>`.
- **WebSocket:** connect to `/ws?token=<jwt>` and send `{"action":"subscribe","order_id":"<uuid>"}`. Adding `&order_id=<uuid>` to the URL subscribes at once.

Both send a `snapshot` first, then `status`, `rider_assigned` and `location` events with the rider's position, distance and ETA.

## Good to know

- `POST /api/support/ask` uses Gemini when `GEMINI_API_KEY` is set, also when it is set in the system environment. Otherwise, or if Gemini fails, it answers from templates over the same data.

- `POST /api/eval/actors` hands out tokens without a login. Set `ENABLE_EVAL_HOOKS=false` anywhere that is not a test deployment.
- With `NODE_ENV=production`, the server refuses to start with the example `JWT_SECRET`.
- Errors always look like `{ "error": { "code", "message", "details" } }`.
