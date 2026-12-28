# Incremental development plan

Stage 1 is the backend and gateway running locally on Docker Compose. Rules are in `AGENTS.md`; the design is in `superpowers/specs/2026-11-30-redesign/`.

## Decisions for stage 1

- Docker Compose (`deploy/compose.yml`, project `harness-redesign`), not k3d. The spec's k3d + Tilt setup arrives in stage 2 with the real runner.
- A **fake LiteLLM** stands in for the model provider. A **fake runner** stands in for the k3s Job.
- Vitest; repo tests use a real Postgres. Fakes only at process boundaries.
- Each track merges small PRs into `feat/redesign-build`; merge at least daily.

## Schedule: three tracks, target Tue 29 Dec

**Goal for the 29th, on local:** sign in, add a model, load a benchmark, start a run that finishes on the fake runner, and make a model call through the gateway.

This is tight: there is no slack. If something slips, cut scope, not tests.

### Mon 28 morning, together: foundation
- [x] `backend/`, `gateway/`, `deploy/compose.yml` (Postgres, Redis, fake LiteLLM), `.env.example`
- [x] zod config, log redaction, error middleware, `/healthz`, `/readyz`
- [x] Kysely migrations for all tables, including the better-auth ones
- [x] Agree the contracts: `specs/api.md`, the proxy record in `specs/data-model.md`, the session shape `{userId, role}`

Tests: bad env stops the service; `/readyz` fails without Postgres or Redis; migrations run twice safely; the stack is healthy from a clean checkout.

Done. Notes for the tracks:

- Start: copy `deploy/.env.example` to `deploy/.env`, set `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET`, then `docker compose -f deploy/compose.yml up -d --build --wait`. It always uses the fake LiteLLM; add `-f deploy/compose.real.yml` for the real one (costs money).
- Tests: `npm test` and `npm run typecheck` in `backend/` and `gateway/`, with the stack's Postgres and Redis up.
- Fill only your own files. Shared and already wired: `app.ts`, `container.ts`, `server.ts`, `*/index.ts`, `contracts/`, `infra/queue.ts`, `auditService`.
- A: `runExecutor`, `runStateRepo`, `infra/runner.ts`, `infra/fakeRunner.ts`, `queue/runProcessor.ts`, `gateway/src/proxy.ts`. Gateway base-URL normalisation and the metadata-address check are still to do.
- B: `routers/{users,models,admin}.ts`, their services and repos, `auth/auth.ts`, `auth/session.ts` (returns signed out until then).
- C: `routers/{benchmarks,runs}.ts`, their services and repos (`runRepo`), `queue/loadProcessor.ts`, `infra/{git,registry}.ts`, new `lib/spec.ts`. Test stand-in for the session: `test/support/session.ts`.
- Run queues are named `run-<benchmark>`: BullMQ rejects `:`.
- A new migration needs a new number and an entry in `db/migrate.ts`; tell the other tracks before adding one.

### Then in parallel

| | A: gateway and runner | B: sign-in and models | C: benchmarks and runs |
|---|---|---|---|
| Mon 28 | Gateway | Google sign-in, roles, `/me` (done) | Spec parser, sample benchmark, load queue, benchmark APIs (done) |
| Tue 29 | Fake runner, proxy id lifecycle, real LiteLLM check | Model APIs, audit rows (done) | Run APIs: create, list, get, cancel (done) |

C uses a test-only stand-in for the session until B merges. It must not be reachable outside tests.

B sign-in done (not yet tried with a real Google client). Admin-only services call `assertAdmin(sessionOf(req))` from `backend/src/auth/session.ts`.

B models done. When creating runs, read the model with `repos.model.lock(id, trx)` and reject it if archived, so a run cannot slip in while it is archived or deleted. `GET /models` returns the whole catalog as one page.

**A tests:** unknown or expired id 401; wrong path, method or model 403; over call cap 429; URL joining; streaming for all three API types; client abort; no key in logs; run goes queued to done; answer compared in the worker; cancel before start never calls the model.

**B tests:** no session 401; non-company account rejected by the server check; `user` gets 403 on admin routes; bad `apiType` or missing price rejected; a model with runs is archived; changes write an audit row.

**C tests:** bad spec, path escape and private egress target rejected; reloading a commit is idempotent; no response contains an answer; same `requestId` returns the same batch; only owner or admin can cancel.

A needs C's run rows on Tuesday; until then seed them in the test.

Track A, gateway and fake runner: done. Notes:

- C: write `runs.settings_snapshot` with `settingsSnapshotSchema` (`backend/src/contracts/settings.ts`), and enqueue with `queue.enqueueRun(benchmarkName, runId)`. The worker reads `timeoutSeconds`, `concurrency` and `result.kind` from `benchmarks.spec`.
- The fake runner makes one model call through the gateway and submits the reply, so a `flag` run succeeds when the answer is `Hello from the fake LiteLLM.`
- A run left `starting` or `running` by a dead worker is marked `error`; resuming it is still under "After the 29th".

Track C, benchmarks and runs: done. Notes:

- The sample benchmark is `docs/sample-benchmark/`. Locally `GIT_PROTOCOLS=https:file` and `REGISTRY=fake` let you register a copy committed inside the backend container; no real image is needed.
- With the fake runner the sample's runs finish `done` but unsuccessful: its answers are not the fake's reply.
- Real GHCR digest lookup is tested only against a stubbed `fetch`; the image revision label is not compared.
- `test/support/session.ts` is still used by `container.test.ts` and `models.test.ts`; the track C tests sign in through the Google flow.

### Tue 29 afternoon, together
- [ ] One smoke script for the whole goal above

Needs: the LiteLLM URL, key and model name. The Google OAuth client is requested from IT on Mon 28; until it arrives, sign-in is verified by tests only and the smoke script uses a test session.

## After the 29th

- [ ] Crash recovery: resume `running`, fail `starting`, re-enqueue lost jobs, no second proxy id
- [x] Global run cap (`MAX_CONCURRENT_RUNS`, default 2) and timeout
- [ ] Gateway graceful drain: open streams finish, new calls get 503
- [x] `GET /compare`
- [ ] Rate limits (429 with `Retry-After`)
- [x] User admin (last admin cannot be demoted), audit view, benchmark refresh, admin list of every benchmark version

## Stage 2: real runner (Milan, from 30 Dec)

`agent/`, k3d and Tilt, run Jobs, NetworkPolicies, bubblewrap sandbox, `egress-proxy/`, `otel-collector`, `frontend/`, CI image builds.

Settle before or during stage 2:
- **Sandbox:** prove bubblewrap works on a k3s node early; it can run in parallel with stage 1.
- `runtime.md` writes `egress:<podIP>` after `POST /run`, so an early tool call can be denied. Write it before.
- `runtime.md` allows agent ingress from `app=worker`; in phase 1 the combined Deployment must carry that label.

## Open questions

- Public hostname, TLS and whether the cluster is reachable outside the company network.
- KV LiteLLM URL and key (only for real-model testing).
- How GHCR digest lookup is tested before a real benchmark image exists (stage 1 uses a fake).
