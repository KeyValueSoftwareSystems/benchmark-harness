# Backend Design

TypeScript ESM on Node with Express 5. One codebase in `backend/`, built into one image. In the first release the api and the BullMQ processors run as **one program** (`server.ts` starts Express and mounts the processors in-process, one Deployment); the code keeps the processor setup separate so a later phase can run `worker.ts` as its own Deployment with the api holding no Kubernetes RBAC.

## Layering: router / service / repo

```mermaid
flowchart TD
  R["Router: validate input, resolve session, shape response"]
  S["Service: rules, permissions, orchestration, transactions"]
  P["Repo: Kysely queries, one aggregate each"]
  I["Infra: k8s, queue, registry, git, crypto, redis"]
  DB[(Postgres)]
  R --> S
  S --> P
  S --> I
  P --> DB
```

- **Router** (`routers/`): HTTP only. Parses and validates input with zod, resolves the session, calls one service method, shapes the response. No business rules, no Kysely, no k8s.
- **Service** (`services/`): business rules, permissions (owner or admin), orchestration, transactions. The only layer that coordinates several repos or infra clients. Throws typed domain errors (`NotFound`, `Forbidden`, `Conflict`, `Invalid`) that one error middleware maps to HTTP.
- **Repo** (`repos/`): the only code that imports Kysely. Each repo owns one aggregate's queries and returns plain typed objects. Repos accept an optional transaction handle so a service can compose them in one `db.transaction()`.
- **Infra** (`infra/`): thin wrappers with narrow interfaces so services are testable with fakes: `k8s` (Kubernetes client), `queue` (BullMQ), `registry` (GHCR digest lookup), `git` (shallow clone), `crypto` (AES-GCM, master key), `redis`.

Dependency rule: routers → services → repos/infra. Nothing imports upward. Services receive their dependencies through a small composition root (`container.ts`), not module singletons, to keep tests simple.

## Folder layout

```
backend/
  package.json  tsconfig.json  Dockerfile
  src/
    server.ts            api entrypoint; starts processors in the same process (phase 1)
    worker.ts            separate worker entrypoint (phase 2 split)
    app.ts               builds the Express app
    container.ts         wires repos, infra, services
    config.ts            env parsing (zod); fails fast
    auth/                better-auth instance, session middleware
    routers/             benchmarks, models, connections, runs, users, admin, health
    services/            benchmarkService, connectionService, modelService,
                         runService, runExecutor, auditService
    repos/               userRepo, benchmarkRepo, challengeRepo, connectionRepo,
                         modelRepo, runRepo, auditRepo
    db/                  kysely.ts, schema.ts (generated or hand-written types),
                         migrations/
    infra/               k8s, queue, registry, git, crypto, redis
    queue/               queue definitions, processors (load, run)
    middleware/          error handler, rate limit, request id
    lib/                 spec parsing (shared zod schema), ids, logging
  test/
```

## Database access (Kysely)

- `pg` Pool with Kysely `PostgresDialect`; the `Database` interface in `db/schema.ts` types every table. Migrations are Kysely `Migrator` files in `db/migrations/`, run by a `migrate` command (a Job on deploy, and at start in local dev).
- JSONB columns (`spec`, `context`, `result`) use typed helpers; all other columns are real columns.
- Repos expose intent-named methods (`runRepo.claimQueued`, `runRepo.markDone`), not generic query builders.

## Auth (better-auth)

- Google social provider only. Restricted two ways: the `hd` hint on the Google request, and a server-side check on the verified email's domain in a `user.create.before` database hook (the hint alone is not a control).
- Database adapter: Kysely, sharing the same pool. better-auth owns `user`, `session`, `account`, `verification`; the app's `users` data is the better-auth user table extended with `role` (`user` | `admin`) and `last_login`. First admins are seeded from an `ADMIN_EMAILS` env list.
- Express 5 mounting: `app.all("/api/auth/*splat", toNodeHandler(auth))` registered **before** `express.json()`. A `requireSession` middleware loads the session and attaches `{userId, role}` to the request. (Verify against the installed versions when implementing.)
- Rate limiting on auth and model/connection endpoints.

## Queues (BullMQ)

- One queue `load` (benchmark loading) and one queue per benchmark, `run:<benchmarkName>`, created on demand. Worker `concurrency` per run queue = the `concurrency` of the newest `ready` version of that benchmark name, re-read when a version is registered. Older queued runs of the same name share that queue and limit (accepted; each run still executes its own pinned image digest).
- BullMQ job payload is only `{runId}`; everything else is read from Postgres. This keeps Redis free of secrets and keeps Postgres authoritative. The **job id is the run id**, so enqueueing the same run twice is a no-op in BullMQ and a worker can look up the job for a run.
- Because the run row is saved before the enqueue, a failure between the two (or Redis losing a job) would leave the run `queued` forever. A sweep in the worker covers this: **at startup and every few minutes** it finds unfinished runs in Postgres and checks for a matching BullMQ job. A `queued` run with no job is enqueued again (using the run id); a `starting` or `running` run with no job is marked `error` (the worker that owned it is gone; state recovery by status is in `specs/runtime.md`).
- The run processor is **idempotent** and re-attaches: it names the namespace and Job after the run id, so a retry after a worker crash finds the existing Job instead of creating a second. On resume it reads the saved run status: `running` means only poll the existing agent, collect the result and clean up (no re-create, no new proxy id, no `POST /run`); `starting` means delete the namespace and mark `error`. Long runs: lock duration with automatic renewal, and `maxStalledCount` of 1 so a crashed worker's run is resumed once, then failed.
- Cancellation: the processor checks `cancel_requested` while waiting for targets and the Pod, once more before `POST /run`, and each poll; the api also removes still-waiting jobs from the queue.
- Timeout: `timeoutSeconds` is measured by the processor from the moment the run becomes `running`, so image pull and Pod start do not eat into the model's time. The Kubernetes Job `activeDeadlineSeconds` is a backstop set to `timeoutSeconds` plus the startup allowance (5m), and the proxy id / egress TTLs are sized to match.

## Run execution (`runExecutor`)

Implemented in the service layer, called by the processor. States: `queued → starting → running → done | error | cancelled | timeout`. Every transition is a Postgres update by `runRepo`, guarded by the expected previous state so concurrent writers cannot go backwards. The sequence is in [specs/runtime.md](specs/runtime.md).

## Configuration

Env vars, validated at start: `DATABASE_URL`, `REDIS_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID/SECRET`, `ALLOWED_EMAIL_DOMAIN` (default `keyvalue.systems`), `ADMIN_EMAILS`, `AWS_REGION` and the Secrets Manager secret id for the master key, `GATEWAY_URL`, `RUN_NAMESPACE_PREFIX`, `GIT_TOKEN` (Secret), `NETRA_TRACE_BASE_URL` (for building run trace links; the Netra key lives in the collector's Secret). Secrets arrive as mounted Secrets, never in logs.

## Errors and logging

One error middleware: domain errors → `{error: {code, message}}` with the right status; unknown errors → 500 with a request id. Structured JSON logs to stdout. A redaction helper strips anything shaped like a key from log and error output.

## Testing

Vitest. Repos against a real Postgres (testcontainers or a service container); services with fake infra; routers via supertest with a stubbed session. A k3d-based smoke test for the run path (a dummy benchmark image that echoes) in CI later.

## Left to the builder

Exact better-auth hook wiring and migration of its tables; zod schema reuse between the spec parser and the API; BullMQ stalled-job tuning; the precise Job/Pod YAML; how the master key is cached and rotated (key version column exists for rotation).
