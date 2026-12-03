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
| `GET /benchmarks/:id` | U | version detail incl. challenges |
| `POST /benchmarks` `{gitUrl, ref}` | A | starts a load; `202` with the row in `loading`. Idempotent per `(name, commit_sha)`: if that commit is already `ready` the existing row is returned; if it is `failed` it is reloaded in place. `challengeKeys` elsewhere are the challenge slugs within that benchmark version |
| `POST /benchmarks/:id/refresh` `{ref?}` | A | registers a new version from the same URL |
| `GET /benchmarks/:id/status` | A | load status and error |

## Connections (write-only keys)

| Method & path | Who | Notes |
|---|---|---|
| `GET /connections` | U | own; never includes a key |
| `POST /connections` `{name, kind, baseUrl?, apiStyle?, key}` | U | `baseUrl` ignored for `litellm`; `custom` requires HTTPS |
| `PUT /connections/:id/key` `{key}` | U (own) | replace |
| `DELETE /connections/:id` | U (own) | `409` if models still reference it |
| `GET /connections/:id/models` | U (own) | list available models if the proxy supports it, else `501` |

## Models

| Method & path | Who | Notes |
|---|---|---|
| `GET /models` | U | own, non-archived by default (`?archived=1`) |
| `POST /models` `{connectionId, modelName, displayName?, thinkingLevel?}` | U | connection must be own |
| `DELETE /models/:id` | U (own) | archives if it has runs, else deletes |

## Runs

| Method & path | Who | Notes |
|---|---|---|
| `POST /runs` `{modelId, benchmarkId, challengeKeys[]}` | U | model must be own; creates a request and one run per challenge; `201` with the run ids |
| `GET /runs` | U | `?scope=mine` (default) or `all`; filters `benchmarkId`, `status`, `modelId`; includes `triggeredBy` |
| `GET /runs/:id` | U | any run (visibility is open by design); full result and error |
| `POST /runs/:id/cancel` | U (own) / A | `409` if already terminal |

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

- Run visibility is open to all signed-in users (the platform plan's "My runs / All runs" toggle for everyone) while **mutations** are owner-or-admin. If runs should be private to their owner, `GET /runs/:id` and `scope=all` tighten to owner-or-admin; this is a policy line in `runService`.
- There is no `/register` endpoint and no agent-facing API on the backend; see [runtime.md](runtime.md).
