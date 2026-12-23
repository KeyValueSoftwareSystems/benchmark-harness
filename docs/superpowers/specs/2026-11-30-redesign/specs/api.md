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
| `GET /benchmarks` | U | current ready version of each benchmark |
| `GET /benchmarks/:id` | U | version detail. Returns `{id, name, title, description, commitSha, status, challenges: [{id, key, title, prompt, tags}]}`. `context`, `answer` and target `env` values are never included; a test asserts no expected answer appears in any response |
| `POST /benchmarks` `{gitUrl, ref}` | A | starts a load; `202` with the row in `loading`. Idempotent per `(name, commit_sha)`: if that commit is already `ready` the existing row is returned; if it is `failed` it is reloaded in place. `challengeKeys` elsewhere are the challenge slugs within that benchmark version |
| `POST /benchmarks/:id/refresh` `{ref?}` | A | registers a new version from the same URL |
| `GET /benchmarks/:id/status` | A | load status and error |

## Connections (write-only keys)

| Method & path | Who | Notes |
|---|---|---|
| `GET /connections` | U | own, non-deleted; never includes a key |
| `POST /connections` `{name, kind, baseUrl?, apiType, key}` | U | `baseUrl` ignored for `litellm`; `custom` requires HTTPS; `baseUrl` is normalized on save (trailing slash and trailing `/v1` stripped); `apiType` is one of `openai-completions`, `openai-responses`, `anthropic-messages` |
| `PUT /connections/:id/key` `{key}` | U (own) | replace; `409` if the connection was deleted (its key is gone) |
| `DELETE /connections/:id` | U (own) | always succeeds (`204`): wipes `key_ciphertext`/`nonce`/`tag`, sets `deleted_at`, keeps the row for history. New runs on its models are rejected; old runs keep their snapshot |
| `GET /connections/:id/models` | U (own) | list available models if the proxy supports it, else `501` |

## Models

| Method & path | Who | Notes |
|---|---|---|
| `GET /models` | U | own, non-archived by default (`?archived=1`) |
| `POST /models` `{connectionId, modelName, displayName?, thinkingLevel?, pricing: {input, output, cacheRead, cacheWrite}, contextWindow, maxOutputTokens}` | U | connection must be own and not deleted; pricing, context window and max output are passed to the agent and copied into each run |
| `DELETE /models/:id` | U (own) | archives if it has runs, else deletes |

## Runs

| Method & path | Who | Notes |
|---|---|---|
| `POST /runs` `{modelId, benchmarkId, challengeKeys[], requestId}` | U | model must be own and its connection not deleted; `requestId` is a client-generated idempotency key stored unique on `run_requests` — a repeated id returns the existing request and run ids (no second batch, no second charge); otherwise creates a request and one run per challenge; `201` with the request id and run ids |
| `GET /runs` | U | `?scope=mine` (default) or `all`; filters `benchmarkId`, `status`, `modelId`; summary rows for everyone: who, model, benchmark/challenge, status, success/score, started, duration; no flag, error or trace |
| `GET /runs/:id` | U | owner/admin: full result, error text and trace link. Other signed-in users: summary only (flag, error text, trace link and details omitted) |
| `POST /runs/:id/cancel` | U (own) / A | `409` if already terminal |
| `POST /run-requests/:id/cancel` | U (own) / A | cancels every unfinished run in the request; returns the affected run ids |

## Compare

| Method & path | Who | Notes |
|---|---|---|
| `GET /compare` | U | `?benchmarkId=<id>` (repeatable) and optional `modelId` filter. One query over `runs`: rows per model × benchmark with `runCount`, `passRate`, `avgCostUsd`, `avgDurationMs`, and per-challenge breakdown for drill-down (challenge key, pass rate, avg cost, avg duration). Uses only summary data, so flags are never exposed |

## Admin

| Method & path | Who | Notes |
|---|---|---|
| `GET /admin/users` | A | |
| `PUT /admin/users/:id/role` `{role}` | A | audited; cannot demote the last admin |
| `GET /admin/audit` | A | filters `actor`, `action`, time range |

## Health

`GET /healthz` (liveness), `GET /readyz` (Postgres, Redis, k8s API reachable). Unauthenticated, no data.

## Rate limits

Per-user limits on `/connections`, `/models` and `POST /runs`; per-IP on `/api/auth/*`. Exceeded → `429` with `Retry-After`.

## Decisions to note

- Run visibility: everyone signed in sees run **summaries** (who, model, benchmark/challenge, status, score, duration), supporting the "My runs / All runs" toggle; the flag, error text, trace link and result details are owner-or-admin only. Mutations stay owner-or-admin. This is a policy line in `runService`.
- Connection delete is a soft delete that wipes the key so a user can always remove a leaked or unwanted key; the row stays for history, and new runs on its models are rejected.
- `POST /runs` is idempotent on `requestId` (from the frontend, which also disables the button while a start is in flight).
- `GET /compare` is a single query over `runs` owned by the backend (no separate reports service in the first release); the UI drill-down links to `GET /runs` with the same filters.
- There is no `/register` endpoint and no agent-facing API on the backend; see [runtime.md](runtime.md). Trace links are included (owner/admin); the UI waterfall chart is deferred.
