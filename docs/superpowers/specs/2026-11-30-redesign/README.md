# Benchmark Harness Redesign: Design

Status: draft for approval. Date: 2026-11-30. Supersedes the Compose-based harness on `main` (see `docs/discussion.md` for the platform plan this builds on).

## Reading order

| Doc | What it covers |
|---|---|
| this file | intent, goals, approaches considered, decisions, open questions |
| [system.md](system.md) | overall architecture: components, cluster layout, flows, security |
| [backend.md](backend.md) | backend architecture (Express, repo/service/router, BullMQ, Kysely, better-auth) |
| [frontend.md](frontend.md) | frontend (ui-sdk): screens, data flow, permissions |
| [specs/challenge-spec.md](specs/challenge-spec.md) | `benchmark.yaml`, benchmark repos, image convention, loading |
| [specs/runtime.md](specs/runtime.md) | how a run executes on k3s: Jobs, namespaces, policies, agent protocol |
| [specs/gateway.md](specs/gateway.md) | LLM gateway: proxy ids, forwarding, host checks |
| [specs/data-model.md](specs/data-model.md) | Postgres schema, Redis keys |
| [specs/api.md](specs/api.md) | REST API |

## Intent

Let everyone at KeyValue test new models on benchmarks the company owns, using their own base URL and key, with a record of who ran what. The old harness was built for one person on one machine: no login, keys held in memory, one SQLite file, and agents handed real API keys. The redesign is a clean slate (the old tree was deleted on purpose; `main` remains the reference) on k3s, with benchmarks loaded dynamically from git repositories.

## Goals

- Google sign-in restricted to `@keyvalue.systems`; roles `user` and `admin`.
- Benchmarks are git repos with a spec. Registering a repo by URL is the only way a benchmark enters the platform; the platform ships no benchmark of its own.
- Every run executes as an isolated Kubernetes Job from a pinned image. Agents never hold a real model key.
- Per-user model connections (KV LiteLLM and custom), keys encrypted at rest and write-only.
- Postgres is the source of truth. Run history, ownership and audit survive restarts.
- Separate, independently built services in one repo: `backend/`, `agent/`, `gateway/`, `frontend/`.
- Benchmarks may declare per-run target services (`benchmark.yaml` `targets`): each image is spun up in the run's own namespace, reachable only by that run's agent, and torn down with the namespace.

## Expected load (first release)

Internal tool for the KeyValue team: expect roughly **30 users**, **~100 runs per day**, and **~10 concurrent runs at peak** (each benchmark declares its own concurrency, typically 2-4). Runs take minutes, so this fits comfortably on a single k3s node; the design is not sized for multi-node or large fan-out.

## First release scope

What must work in the first release (phase 1):

- Google sign-in restricted to `@keyvalue.systems`, roles `user` and `admin`; admins seeded from `ADMIN_EMAILS`.
- Per-user connections (KV LiteLLM and custom) with encrypted, write-only keys: add, replace key, and delete (delete wipes the key and stops new runs on its models).
- Add a model to a connection with its exact pi API type, thinking level, price and token limits; list models from the connection where the proxy supports it.
- Admin registers an existing benchmark repo by URL; the worker loads and validates it and pins image digests.
- Start a run (model + challenges) idempotently, cancel one run or a whole batch, and see progress and results.
- Runs execute as restricted Kubernetes Jobs in per-run namespaces with the bubblewrap sandbox and tool allowlist; a proxy id permits only the run's model, its chat endpoint, and a per-run call cap; the worker compares the submitted answer against the answer stored in Postgres.
- Runs record turns, token counts and cost. All signed-in users see run summaries; the flag, error text and trace link are visible to the owner and admins.
- Runs export spans through the in-cluster `otel-collector` to Netra; run detail links to the trace in Netra (no waterfall chart).
- A comparison table (models × benchmarks: pass rate, average cost, average duration, drill-down to each challenge) — a single query over `runs`, no separate reports service.
- Audit log and rate limits.

Deferred to phase 2 (later):

- **Egress proxy** (`egress-proxy/`): first release runs benchmarks with no internet (`egress.domains` must be empty; raw TCP `egress.hosts` still works through NetworkPolicy). Needed only when a benchmark's tools need internet access, so it can wait.
- **Trace waterfall chart** in the UI: run detail keeps a link to the trace in Netra; add the chart later if people ask for it.
- **Separate API and worker processes**: phase 1 runs the API and the BullMQ processors as one program in one Deployment. Splitting into two Deployments (and giving the API no Kubernetes RBAC) is a later step.
- **Agent bridge** (`createAgent`) in the frontend: using ui-sdk components keeps it easy to add later.
- **Postgres backups** and a restore drill.
- **Separate reports service** (the comparison screen is in phase 1 as a query over `runs`).

## Non-goals (for this design)

- Testing agentic or multi-agent systems; engineers building benchmarks through the UI (template upload); budgets (LiteLLM owns spend limits); multi-node scheduling; the reports and Slack-bot services (they will read Postgres later).

## Anti-goals

- A platform that builds images. The platform pulls images; benchmark repos build them.
- Key material in cluster env vars, logs, API responses or the agent's reach.
- Benchmark code changing under a running or past result: loading pins commit and image digest.

## Approaches considered

How runs are dispatched and executed:

1. Redis stream + bare Pods (closest to the old code). Smallest change, but own lifecycle code for timeouts, cancels and crashes.
2. Postgres-only queue (`SKIP LOCKED`) + Kubernetes Jobs, dropping Redis. Fewest parts.
3. A `BenchmarkRun` CRD and operator. Most Kubernetes-native, most work, little gain on one node.

**Chosen (by you):** BullMQ for the queue, so Redis stays. My call on top: the BullMQ processor creates one Kubernetes Job per run and waits on it; Postgres, not BullMQ, is the source of truth for run state; the processor is idempotent (Job named after the run id).

Why keep Redis and BullMQ rather than a Postgres queue (`pg-boss`): the per-benchmark queue `run:<benchmark>` directly models the per-benchmark concurrency limit, and BullMQ gives us delayed retries, stalled-job detection and worker wakeups without hand-rolling them. At the expected load (about 10 concurrent runs) this is small, not a scaling problem; proxy-id lookups on every model call are also a cheap Redis GET. Revisit `pg-boss` and move proxy ids to Postgres only if Redis ends up being the sole reason to run it.

How a benchmark's agent image comes to exist:

1. Benchmark repo CI builds and pushes (chosen). 2. Cluster builds on load. 3. Extension injected at pod start from the repo.

**Chosen (by you):** option 1, on GHCR. This repo's workflow publishes the base agent image; benchmark repos are `FROM` it.

How benchmarks are registered: **register by URL** (chosen), admins only in v1 (my call).

## Decisions

By you: k3s; Express; better-auth; Kysely; repo/service/router layering; BullMQ; a SvelteKit frontend (ui-sdk for components); `backend/` and `agent/` as subfolders; challenges loaded from git via a spec, with the agent image as a base image extended per benchmark; GHCR for images; register by URL; single node most likely.

My calls, to check while reading:

- A `gateway/` service and a `deploy/` folder (k3s manifests, Kustomize) are added alongside the four named folders.
- The agent receives its context and proxy id from a per-run Secret, not from a `/register` call, and the backend pulls results from the agent (no agent-to-backend traffic). This removes the `/register` key-leak path entirely.
- The benchmark spec names an image repository; the backend resolves the tag as the commit SHA and pins the digest.
- Run state in Postgres, runtime-only data (proxy ids, BullMQ) in Redis.
- Admins register benchmarks; users run them.
- Node-level GHCR credentials in k3s `registries.yaml`.

Decided by you after the reviewer pass: **tool traffic to the internet goes through an allowlisting egress proxy** (`egress-proxy/`), because `/etc/hosts` tricks are bypassable; raw TCP targets stay NetworkPolicy rules. My calls on top: it is a small Node service sharing the gateway's host-check module (squid is an acceptable alternative for the builder); it identifies runs by source Pod IP via Redis; no DNS egress from run Pods. **Deferred to phase 2** (see First release scope): phase 1 benchmarks run with `egress.domains` empty and `egress.hosts` only.

Decided by you after the reviewer pass: **a tool sandbox (bubblewrap) is required** because some models explore more files than they should; it also hides secrets and answer material from the model. See `specs/runtime.md`.

Added after the reviewer pass (my calls): `agent/` is copy-and-adapt from `main` with the pi version pinned from `main`'s lockfile; a defined result envelope; a Netra OTLP relay (`otel-collector`) in the cluster instead of per-run Netra keys (stays in the first release); plain `http://` allowed only for the configured KV LiteLLM origin; re-registering a known commit is idempotent; the backend decrypts keys for model listing through the shared host check; RBAC list extended; phase 1 runs the API and worker as one program in one Deployment.

## Open questions

0. **Needed from you before a plan:** (a) how the backend and gateway authenticate to AWS Secrets Manager from the k3s node (instance profile, static IAM key in a Secret, or OIDC), and whether the node is on AWS; (b) the public hostname, TLS termination (Traefik plus cert-manager?) and whether the cluster is reachable outside the company network, because Google OAuth redirect URLs and cookie settings depend on them.
00. **Sandbox feasibility on the node:** the exact seccomp/user-namespace setup for bubblewrap under the `restricted` Pod Security profile, and how pi lets an extension override or disable its built-in tools (`read`, `write`, `edit` as well as `shell`). Both to verify early in the build. The `otel-collector` stays in the first release; only the UI waterfall chart is deferred.
1. **ui-sdk (resolved, to confirm):** read from the project's `ui-sdk` skill. It is a headless behaviour library with Svelte support, so it fits SvelteKit; [frontend.md](frontend.md) now has a "Using ui-sdk" section. Still to verify once the packages are installed: the `@ui-sdk/svelte` docs' current guidance on SvelteKit with `ssr = false`. The trace waterfall chart is out of the first release (run detail links to Netra instead).
2. Which domains and raw targets do the first real benchmarks need? (Mechanism is decided: `egress.domains` through the proxy in phase 2, `egress.hosts` through NetworkPolicy now; default is none.)
3. KV LiteLLM base URL, and whether `/v1/models` works with a user's virtual key.
4. Can one user hold several LiteLLM keys?
5. Token usage and cost: resolved — the gateway does not need to parse usage. pi reports turns, tokens and cost from the model price in `models.json`; the base agent puts them in the result envelope and the worker stores them on `runs`. Confirm the pinned pi version exposes these fields.
6. Where do per-model result files and reports live (Postgres JSONB in v1, my call)? The first-release comparison screen is a query over `runs`; a separate reports service stays deferred.
7. Local development loop (decided): k3d for the cluster pieces, driven by Tilt for the long-lived harness services (see [specs/runtime.md](specs/runtime.md#local-development)); the old "always Docker Compose" rule no longer fits. Tilt does not manage per-run namespaces, Jobs or target Pods — the worker does.
8. Spec details a real benchmark may need (files mounted into the agent, per-challenge resources); v1 assumes everything is baked into the image.
9. Not yet verified: better-auth with Express 5 (documented to work when its handler is mounted before the JSON body parser); streaming through the gateway for both API styles; LiteLLM model-list and thinking-level handling.
