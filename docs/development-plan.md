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
- [ ] `backend/`, `gateway/`, `deploy/compose.yml` (Postgres, Redis, fake LiteLLM), `.env.example`
- [ ] zod config, log redaction, error middleware, `/healthz`, `/readyz`
- [ ] Kysely migrations for all tables, including the better-auth ones
- [ ] Agree the contracts: `specs/api.md`, the proxy record in `specs/data-model.md`, the session shape `{userId, role}`

Tests: bad env stops the service; `/readyz` fails without Postgres or Redis; migrations run twice safely; the stack is healthy from a clean checkout.

### Then in parallel

| | A: gateway and runner | B: sign-in and models | C: benchmarks and runs |
|---|---|---|---|
| Mon 28 | Gateway | Google sign-in, roles, `/me` | Spec parser, sample benchmark, load queue, benchmark APIs |
| Tue 29 | Fake runner, proxy id lifecycle, real LiteLLM check | Model APIs, audit rows | Run APIs: create, list, get, cancel |

C uses a test-only stand-in for the session until B merges. It must not be reachable outside tests.

**A tests:** unknown or expired id 401; wrong path, method or model 403; over call cap 429; URL joining; streaming for all three API types; client abort; no key in logs; run goes queued to done; answer compared in the worker; cancel before start never calls the model.

**B tests:** no session 401; non-company account rejected by the server check; `user` gets 403 on admin routes; bad `apiType` or missing price rejected; a model with runs is archived; changes write an audit row.

**C tests:** bad spec, path escape and private egress target rejected; reloading a commit is idempotent; no response contains an answer; same `requestId` returns the same batch; only owner or admin can cancel.

A needs C's run rows on Tuesday; until then seed them in the test.

### Tue 29 afternoon, together
- [ ] One smoke script for the whole goal above

Needs: the LiteLLM URL, key and model name. The Google OAuth client is requested from IT on Mon 28; until it arrives, sign-in is verified by tests only and the smoke script uses a test session.

## After the 29th

- [ ] Crash recovery: resume `running`, fail `starting`, re-enqueue lost jobs, no second proxy id
- [ ] Global run cap and timeout
- [ ] Gateway graceful drain: open streams finish, new calls get 503
- [ ] `GET /compare`, rate limits (429 with `Retry-After`)
- [ ] User admin (last admin cannot be demoted), audit view, benchmark refresh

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
