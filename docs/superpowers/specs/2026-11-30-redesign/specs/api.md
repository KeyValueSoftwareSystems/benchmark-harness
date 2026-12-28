# REST API

Base path `/api`. JSON in and out. Auth: better-auth session cookie; better-auth's own routes live under `/api/auth/*`. Unauthenticated requests get `401`. Errors: `{"error":{"code":"...","message":"..."}}`. Paginated lists take `limit` (default 50, max 200) and `cursor` and return `{items, nextCursor}`.

Permissions: **U** = any signed-in user (own data), **A** = admin. "Own" means `user_id` equals the caller.

## Session

| Method & path | Who | Notes |
|---|---|---|
| `GET /me` | U | `{id, email, name, role}` |

## Benchmarks

| Method & path | Who | Notes |
|---|---|---|
| `GET /benchmarks` | U | current ready version of each benchmark, with `challengeCount` |
| `GET /benchmarks/:id` | U | version detail. Returns `{id, name, title, description, commitSha, status, challenges: [{id, key, title, prompt, tags}]}`. `context`, `answer` and target `env` values are never included; a test asserts no expected answer appears in any response |
| `POST /benchmarks` `{gitUrl, ref}` | A | starts a load; `202` with the row in `loading`. Idempotent per `(name, commit_sha)`: if that commit is already `ready` the existing row is returned; if it is `failed` it is reloaded in place. `challengeKeys` elsewhere are the challenge slugs within that benchmark version |
| `POST /benchmarks/:id/refresh` `{ref?}` | A | registers a new version from the same URL |
| `GET /benchmarks/:id/status` | A | load status and error |

## Models (shared catalog)

| Method & path | Who | Notes |
|---|---|---|
| `GET /models` | U | shared catalog, non-archived by default (`?archived=1`) |
| `POST /models` `{modelName, displayName?, apiType, thinkingLevel?, pricing: {input, output, cacheRead, cacheWrite}, contextWindow, maxOutputTokens}` | A | `modelName` is the LiteLLM model id; `apiType` is `openai-completions`, `openai-responses` or `anthropic-messages`; pricing, context window and max output are passed to the agent and copied into each run |
| `DELETE /models/:id` | A | archives if it has runs, else deletes |

There are no connections or per-user keys: the gateway always calls KV LiteLLM with one static key from a Secret.

## Runs

| Method & path | Who | Notes |
|---|---|---|
| `POST /runs` `{modelId, benchmarkId, challengeKeys[], requestId}` | U | model must exist in the shared catalog and not be archived; `requestId` is a client-generated idempotency key stored unique on `run_requests` — a repeated id returns the existing request and run ids (no second batch, no second charge); otherwise creates a request and one run per challenge; `201` with `{id, runIds}`, where `id` is the run request. Another user's `requestId` is a `409` |
| `GET /runs` | U | `?scope=mine` (default) or `all`; filters `benchmarkId`, `status`, `modelId`; summary rows for everyone: who, model, benchmark/challenge, status, success/score, started, duration; no flag, error or trace |
| `GET /runs/:id` | U | owner/admin: full result, error text and trace link. Other signed-in users: summary only (flag, error text, trace link and details omitted) |
| `POST /runs/:id/cancel` | U (own) / A | `409` if already terminal |
| `POST /run-requests/:id/cancel` | U (own) / A | cancels every unfinished run in the request; returns the affected run ids |

## Compare

| Method & path | Who | Notes |
|---|---|---|
| `GET /compare` | U | `?benchmarkId=<id>` (repeatable) and optional `modelId` filter. One query over `runs`: rows per model × benchmark with `runCount`, `passRate`, `avgCostUsd`, `avgDurationMs`, and per-challenge breakdown for drill-down (challenge key, pass rate, avg cost, avg duration). Counts `done`, `error` and `timeout` runs; `benchmarkId` is required. Uses only summary data, so flags are never exposed |

## Admin

| Method & path | Who | Notes |
|---|---|---|
| `GET /admin/users` | A | |
| `PUT /admin/users/:id/role` `{role}` | A | audited; cannot demote the last admin |
| `GET /admin/audit` | A | newest first; filters `actor` (user id), `action`, `from`, `to` |
| `GET /admin/benchmarks` | A | every version including `loading` and `failed`, with `gitUrl`, `ref` and load error |

## Health

`GET /healthz` (liveness), `GET /readyz` (Postgres, Redis reachable; the k8s API check arrives with the real runner in stage 2). Unauthenticated, no data.

## Rate limits

Per-user limits on `POST /runs` and per-admin limits on model writes; per-IP on `/api/auth/*`. Exceeded → `429` with `Retry-After`.

## Decisions to note

- Run visibility: everyone signed in sees run **summaries** (who, model, benchmark/challenge, status, score, duration), supporting the "My runs / All runs" toggle; the flag, error text, trace link and result details are owner-or-admin only. Mutations stay owner-or-admin. This is a policy line in `runService`.
- Models are a shared admin-managed catalog backed by KV LiteLLM; there are no per-user connections, custom providers or key endpoints, and the gateway uses one static LiteLLM key.
- `POST /runs` is idempotent on `requestId` (from the frontend, which also disables the button while a start is in flight).
- `GET /compare` is a single query over `runs` owned by the backend (no separate reports service in the first release); the UI drill-down links to `GET /runs` with the same filters.
- There is no `/register` endpoint and no agent-facing API on the backend; see [runtime.md](runtime.md). Trace links are included (owner/admin); the UI waterfall chart is deferred.

The backend serves Swagger UI for these routes at `/docs` (no sign-in; calls made from it use the session cookie).
