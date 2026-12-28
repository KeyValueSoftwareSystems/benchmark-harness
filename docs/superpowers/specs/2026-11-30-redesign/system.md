# System Design

## Components

| Component | Folder | Runtime | Role |
|---|---|---|---|
| frontend | `frontend/` | SvelteKit static SPA (ui-sdk components), served by nginx | users and admins operate the platform |
| backend api | `backend/` | Express, Deployment `backend` (phase 1 runs the processors in the same program) | REST, auth, benchmark loading, enqueueing |
| backend worker | `backend/` (same image; separate entrypoint in phase 2) | same Deployment as the api in phase 1; separate Deployment `worker` in phase 2 | BullMQ processors that drive k8s Jobs |
| gateway | `gateway/` | Deployment `gateway` | only path from agents to KV LiteLLM; holds the one static LiteLLM API key from a Secret |
| agent (base image) | `agent/` | image on GHCR | pi agent host + HTTP protocol; extended by benchmark repos |
| benchmark images | external repos | images on GHCR | `FROM` the base image plus the benchmark's extension and assets |
| otel-collector | `deploy/` | Deployment | receives agents' OTLP spans in-cluster and forwards them to Netra; holds the Netra key so agents never do |
| egress-proxy | `egress-proxy/` | Deployment | the only route from agent tools to the internet: HTTP(S) forward proxy enforcing a per-run domain allowlist |
| Postgres | `deploy/` | StatefulSet | users, benchmarks, shared model catalog, runs, audit |
| Redis | `deploy/` | StatefulSet | BullMQ queues, proxy ids |
| k3s | host | single node | schedules everything above and the runs |

```mermaid
flowchart LR
  user([Browser]) -->|HTTPS| ing[Ingress]
  git[(Git repo)]
  ghcr[(GHCR)]
  llm[(KV LiteLLM)]
  netra[(Netra)]

  subgraph H["namespace: harness"]
    fe[frontend, nginx]
    api[api]
    worker["worker (same program as api in phase 1)"]
    gw[gateway]
    otel[otel-collector]
    px[egress-proxy]
    pg[(Postgres)]
    rd[(Redis)]
  end

  subgraph R["namespace: run-id, one per run"]
    agent[agent Pod]
    tgt[target Pods + Services]
  end

  ing --> fe
  ing -->|/api| api
  api --> pg
  api --> rd
  worker --> pg
  worker --> rd
  worker -->|"create namespace, Secret,<br/>policy, targets, Job"| R
  worker -->|"HTTP 8080: run, state, result"| agent
  agent -->|"declared target ports only"| tgt
  agent -->|"model calls with proxy id"| gw
  agent -->|OTLP spans| otel
  agent -->|"tool HTTP(S) via proxy"| px
  px -->|"allowlisted domains only"| web[(Allowed sites)]
  px --> rd
  gw --> rd
  gw -->|"static LiteLLM key from Secret"| llm
  otel --> netra
  worker -.->|clone spec| git
  worker -.->|"resolve digest"| ghcr
  R -.->|"image pull by k3s"| ghcr
```

## Cluster layout

- Namespace `harness`: api, worker (same Deployment in phase 1), gateway, frontend, otel-collector, egress-proxy, Postgres, Redis, RBAC for the worker.
- One namespace `run-<runId>` per run, holding the agent Job, any target Pods/Services declared in `benchmark.yaml`, a Secret with the run's env, and the NetworkPolicies. Deleting the namespace is the whole cleanup.
- Worker ServiceAccount: create/get/watch/patch/delete Namespaces (patch for the Pod Security labels), and Jobs, Secrets, NetworkPolicies, ResourceQuotas, Pods (read, and logs) in the run namespaces. The authoritative list is whatever `runtime.md` creates; extend this if it grows. Nothing cluster-wide beyond namespace management. In phase 1 the combined api+worker Deployment runs under this ServiceAccount; once split in phase 2 the api gets its own ServiceAccount with no Kubernetes permissions.
- Manifests live in `deploy/` (Kustomize base plus a local overlay). Local dev runs on k3d and is driven by a root `Tiltfile` for the long-lived harness services (see `specs/runtime.md`); per-run namespaces, Jobs and target Pods are created by the worker, not Tilt.

## Flows

### Register a benchmark (admin)

```mermaid
sequenceDiagram
  actor Admin
  participant API as api
  participant Q as BullMQ load queue
  participant W as worker
  participant Git
  participant GHCR
  participant DB as Postgres
  Admin->>API: POST /benchmarks gitUrl, ref
  API->>DB: insert benchmark, status loading
  API->>Q: enqueue load
  API-->>Admin: 202 loading
  Q->>W: load job
  W->>Git: shallow clone ref
  W->>W: parse and validate benchmark.yaml, challenges
  W->>GHCR: resolve image:commit-sha to digest
  alt image missing or spec invalid
    W->>DB: status failed, load_error
  else ok
    W->>DB: insert version and challenges, status ready
  end
```

1. `POST /benchmarks {gitUrl, ref}`. The api records a `benchmarks` row in status `loading` and enqueues a load job.
2. The worker shallow-clones the ref (git token from a cluster Secret for private repos), reads `benchmark.yaml`, validates it against the schema ([challenge-spec.md](specs/challenge-spec.md)).
3. It resolves the agent `image:<commit sha>` and each `targets[].image:<commit sha>` to a digest in GHCR. A missing image fails the load with a clear message ("CI has not published this commit yet").
4. It upserts the benchmark version and its challenges in one transaction and marks it `ready`. Re-registering the same URL with a new ref or commit creates a new version; old runs keep pointing at their version.

### Start a run (user)

```mermaid
sequenceDiagram
  actor User
  participant API as api
  participant DB as Postgres
  participant Q as BullMQ run queue
  participant W as worker
  participant K as k3s API
  participant A as agent Pod
  participant T as target Pods
  participant GW as gateway
  User->>API: POST /runs modelId, benchmarkId, challengeKeys, requestId
  API->>DB: run_requests and runs, status queued
  API->>Q: one job per run, job id = run id
  Q->>W: run job
  W->>DB: starting
  W->>K: namespace, NetworkPolicies
  W->>K: target Pods + Services (wait ready)
  W->>K: Secret (with target hosts), Job
  W->>W: store proxy id in Redis
  K->>A: start Pod from image digest
  W->>W: check cancel_requested, deadline
  W->>A: POST /run prompt
  W->>DB: running (model timer starts)
  loop every 2s until done, error, cancel or deadline
    W->>A: GET /state
    A->>GW: model calls with proxy id
    A->>T: reach declared target ports
  end
  W->>A: GET /result
  W->>W: compare submitted answer with Postgres answer
  W->>DB: store result, done
  W->>W: delete proxy id
  W->>K: delete namespace
```

1. `POST /runs {modelId, benchmarkId, challengeKeys, requestId}`. The api checks the model exists in the shared catalog (not archived) and the benchmark is `ready`. `requestId` is unique on `run_requests`: if the same id is sent again, the existing request and its run ids are returned instead of starting a second batch. Otherwise it inserts a `run_requests` row and one `runs` row per challenge (`queued`), copying the model's settings into each run (see [specs/data-model.md](specs/data-model.md)), then enqueues one BullMQ job per run on the benchmark's queue with the run id as the job id.
2. A worker takes the job (per-benchmark concurrency), marks the run `starting`, and:
   - creates `run-<id>` and the NetworkPolicies;
   - creates the target Pods and Services declared in `benchmark.yaml` and waits for each target to become ready, checking `cancel_requested` while waiting (see [specs/runtime.md](specs/runtime.md));
   - reads the target Service ClusterIPs and creates the per-run Secret (gateway URL, proxy id, model config, challenge context, `TARGET_<NAME>_HOST`/`TARGET_<NAME>_PORT`);
   - writes the proxy id to Redis (run id, model name, exact API type, call cap; TTL = timeout + startup allowance + margin);
   - creates the Job from `image@digest`, `activeDeadlineSeconds` = timeout + startup allowance.
3. It waits for the Pod to become ready (checking `cancel_requested`), checks `cancel_requested` once more, calls the agent's `POST /run` with the prompt, and **marks the run `running` and starts the model timer**. It then polls `GET /state`. The agent reaches the targets on their declared ports only; targets have no egress and are reachable by no other run.
4. On `done` it fetches `GET /result`, compares the submitted answer with the expected answer stored in Postgres, writes the result with turns, token counts and cost to Postgres, and marks the run `done`. On error, timeout or cancel it records that instead.
5. In a `finally`: delete the proxy id, give the agent time to flush logs (SIGTERM grace), delete the namespace — which removes both the agent Job and every target Pod/Service.
6. A worker that died mid-run is recovered by status (see [specs/runtime.md](specs/runtime.md#failure-handling)), and a periodic sweep in the worker re-enqueues `queued` runs that have no BullMQ job.

### Model calls

The agent's model config (`models.json`) points at the gateway with the proxy id as its API key, the run's model name, the exact pi API type (which fixes the chat endpoint path and auth header), and the model's price, context window and max output. The gateway looks the id up, rejects any path or `model` other than the ones the proxy record allows, enforces a per-run call cap, and forwards to the platform-configured KV LiteLLM origin with the one static LiteLLM key. Details in [specs/gateway.md](specs/gateway.md).

### Manage the model catalog (admin)

Admins add and archive models in the shared catalog: LiteLLM model id, exact pi API type, thinking level, price and token limits. Users pick any catalog model when starting a run. There are no per-user connections or keys; the product only talks to KV LiteLLM.

### Cancel

`POST /runs/:id/cancel` (owner or admin) sets `cancel_requested`; `POST /run-requests/:id/cancel` cancels every unfinished run in the batch. The worker checks `cancel_requested` while waiting for targets and the Pod, once just before `POST /run`, and on each poll, then deletes the namespace and records `cancelled`. Queued runs are removed from BullMQ directly. A cancel during startup therefore stops before the model is prompted.

## Security model

- **Model key:** one static KV LiteLLM API key, stored in a `harness`-namespace Secret mounted only into the gateway. There are no per-user keys and no key storage in Postgres. The key never appears in run Pods, API responses, logs or benchmark repos. A run (and any hostile model) only ever holds a revocable proxy id.
- **Agents:** the Pod's env holds a revocable proxy id, the gateway URL, the collector's OTLP endpoint and the egress proxy URL (plus the run's target hosts), never a key. The proxy id is bound to the run's model name and API type and allows only that model's chat endpoint(s) with a call cap. Egress is deny-all except the gateway, the collector, the egress-proxy, the benchmark's own target Pods, and any spec-declared allowlist validated by the admin at registration.
- **Answers:** an expected answer (e.g. a flag) is stored in Postgres only. The agent never sees it: the extension returns what the model submitted and the worker compares it with the stored answer. Challenge `context` is sent to the agent only for non-answer data.
- **Network:** NetworkPolicies in each run namespace allow the agent ingress only from the worker's Pods (to port 8080) and egress only to the gateway, otel-collector and egress-proxy in `harness`, the benchmark's own target Pods (on their declared ports), and any spec allowlist. Target Pods accept traffic only from the agent, have egress denied, and are visible to no other run. Postgres and Redis accept connections only from `harness` namespace Pods; no run Pod can reach them. k3s's bundled flannel enforces NetworkPolicy.
- **Egress proxy:** agent tools reach the internet only through `egress-proxy`. The run's NetworkPolicy allows egress to the gateway, the collector, the proxy and the run's own target Pods and nothing else (no DNS egress, so no DNS tunnelling; service addresses are injected as ClusterIPs). The proxy allows or denies each request by `CONNECT` hostname or `Host` against the run's `egress.domains`, identifies the run by source Pod IP (the worker writes `egress:<podIP>` to Redis at start and deletes it at the end), resolves the name itself and applies a private-address (metadata/link-local) check, and does no TLS interception. Raw TCP targets are IP and port rules in the NetworkPolicy from `egress.hosts`.
- **Tool sandbox:** inside each agent Pod, **every model-facing tool** — the shell tool and pi's built-in `read`, `write` and `edit` — runs in a bubblewrap sandbox (or those built-ins are disabled and replaced by sandboxed equivalents, keeping an explicit tool allowlist) with an empty environment, a read-only root, a private `/proc` and a single writable `/work` (see `specs/runtime.md`). The agent host's env, code and extensions are not visible to the model.
- **Pods:** run Pods use a restricted Pod Security profile (non-root, no privilege escalation, dropped capabilities, no service-account token mounted) and CPU/memory limits plus a namespace ResourceQuota.
- **Supply chain:** images are pinned by digest at load; a benchmark's image can only change by registering a new version.
- **Auth:** Google sign-in via better-auth, domain-restricted; sessions in Postgres; roles checked in the service layer, not only the router.
- **Audit:** model, benchmark and run actions are recorded in `audit_log` (never key material).

## Image and release pipeline

- `.github/workflows/agent-image.yml`: builds `agent/` and pushes `ghcr.io/<org>/bench-agent-base:<sha>` and `:latest`. Another workflow does the same for backend, gateway and frontend images.
- A reusable workflow template (documented, shipped in `docs/`) for benchmark repos: build `FROM` the base image, tag with the commit SHA, push to GHCR.
- k3s pulls from GHCR; credentials for private images are configured once in `/etc/rancher/k3s/registries.yaml`.

## Observability

The agent keeps the existing approach: observability spans created from pi events by an extension in the base image, exported over OTLP to the in-cluster `otel-collector`, which forwards to Netra with the key held in a `harness`-namespace Secret (a relay keeps the Netra key out of run Pods and avoids DNS-to-CIDR egress rules for a CDN-fronted host). The backend stores the trace link on the run, and run detail links out to Netra; the UI waterfall chart is deferred. The backend logs structured JSON to stdout; the agent keeps its protocol output clean and logs to stderr, redacting key-shaped strings.
