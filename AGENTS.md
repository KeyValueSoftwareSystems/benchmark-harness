# AGENTS.md

## Redesign rules (`backend/`, `gateway/`, `agent/`, `frontend/`, `egress-proxy/`, `deploy/`)

These override the older sections below for new code. Design: `docs/superpowers/specs/2026-11-30-redesign/`. Daily plan and tests: `docs/development-plan.md`.

### Git
- **No AI attribution.** No `Co-Authored-By`, session links or "Generated with" lines in any commit or PR.
- Conventional Commits (`feat(gateway): ...`). One logical change per commit; subject under 72 characters, body only for a reason the diff cannot show.
- Branch from `main`, merge by PR. Commit and push only when asked.

### Code
- TypeScript ESM, `strict`, no `any`. Run with `node --experimental-strip-types` (no `enum`, no parameter properties), `.ts` import extensions, tabs.
- Backend layering: router → service → repo/infra, never upward. Only repos import Kysely. Wiring lives in `container.ts`.
- Validate every external input with zod (HTTP, env, benchmark YAML, agent results). Fail fast on bad config.
- **Comments only for why** the code cannot show, one line. No file banners, no restating the code, no commented-out code.
- Reuse before writing; standard library before a dependency. No abstraction or option without a second real use. Pin dependencies with a lockfile.
- State changes are idempotent and guarded by the expected previous state.

### Security
- Never log or return keys, proxy ids, flags or answers. The LiteLLM key exists only in the gateway.
- Secrets live in gitignored `.env` files; commit `.env.example` only. Never overwrite an existing `.env`.
- Real model calls cost money: ask first. Tests use the fake LiteLLM.

### Done means
- Tests for the change pass, typecheck passes, and the stack starts from a clean checkout.
- Behaviour that differs from the spec updates the spec in the same PR.
- `docs/development-plan.md` is ticked and notes anything moved.

## Current harness (`src/`, `docker/`)

Leave `src/` and the root `docker-compose.yml` unchanged while building the redesign.

Benchmark harness on pi agents (`@earendil-works/pi-coding-agent`): per-benchmark Docker images, an express API that queues jobs (Redis streams) and provisions an agent container, plus any benchmark services, per job. See `README.md` for architecture and usage.

### Rules

- **Development is always through Docker Compose.** Build and run with `docker compose` / `npm run up`; don't run the agent or API directly on the host. Images contain the code (no bind mounts), so rebuild after changes.
- **Dockerfiles live in `docker/`, one per benchmark** (`Dockerfile.<benchmark>`, plus `Dockerfile.api`). Each benchmark Dockerfile copies only `observability` and its own extension into `./extensions`, and sets `ENV NETRA_APP_NAME=<benchmark>`.
- **Extension source lives in `src/extensions/<name>/`** (each with an `index.ts`); in the container they sit at `/app/extensions/<name>`. `src/agent/config.ts` loads each subdirectory as its own extension.
- Agent processes keep **stdout clean** for protocol output; log to stderr (`console.error`).
- **Never log or return model API keys.** Use `redact()` from `src/shared/types.ts`. Only the `api` service receives `MODELS`.
- Never commit `.env` (gitignored). Don't overwrite an existing `.env`; it may hold real keys.

### Conventions

- TypeScript ESM, run with `node --experimental-strip-types` (no build step); imports use `.ts` extensions. Tabs for indentation.
- Typecheck with `npx tsc` (`npm run typecheck`).
- Observability spans are created manually from pi events (`src/extensions/observability/index.ts`). Netra's `instruments: new Set()` does NOT disable auto-instrumentation (empty set falls back to all defaults).
- pi docs are installed locally at `node_modules/@earendil-works/pi-coding-agent/docs/` (`sdk.md`, `rpc-commands.md`, `extensions.md`, `models-configuration.md`); prefer them over web docs for the installed version.

### Gotchas

- A pi session process hosts one session, so every job gets its own agent container, started by the API (`src/api/docker/agent.ts`). The agent learns its model by calling `/register {jobId}`; keys never go in container env.
- Each benchmark has a handler in `src/api/benchmarks/` that owns everything it provisions and must tear it down. Cyber challenges live in `resources/cyber/challenges/` and must stay self-contained (no `container_name`, published ports or external networks).
- The API shells out to the docker CLI through the mounted socket (never give agents the socket) and mounts `resources/` at its host path, because compose projects run against the host daemon.
- `session_start` only fires after `session.bindExtensions()` (done in `src/agent/server.ts`).
- A custom baseUrl/apiKey provider can't be set over RPC; it comes from a generated `models.json` (`writeModelsJson` in `src/agent/config.ts`).
