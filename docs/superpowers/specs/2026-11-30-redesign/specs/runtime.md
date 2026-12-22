# Runtime: Running a Job on k3s

## Objects created per run

```mermaid
flowchart TB
  subgraph NS["Namespace run-id, Pod Security restricted"]
    q[ResourceQuota]
    s["Secret run-env: gateway URL, proxy id,<br/>context, target hosts/ports"]
    np["NetworkPolicies<br/>agent-isolation + target-isolation"]
    j["Job agent, backoffLimit 0, activeDeadline"]
    j --> p[Pod, image at digest, non-root]
    s -.->|envFrom| p
    t["target Pods (app=target)<br/>+ one Service per target"]
  end
  w[worker] -->|ingress 8080 only| p
  p -->|egress| gw[gateway]
  p -->|egress| ot[otel-collector]
  p -->|"tool HTTP(S)"| px[egress-proxy]
  px -->|"egress.domains only"| web[allowed sites]
  p -->|"egress, spec allowlist only"| ex[extra hosts]
  p -->|"declared target ports only"| t
```

All in namespace `run-<runId>` (full UUID, lowercase), created by the worker:

1. **Namespace** with labels `harness/run=<runId>`, `harness/benchmark=<name>`, `harness/owner=<userId hash>` and Pod Security `restricted` enforced.
2. **ResourceQuota** (CPU/memory matching the spec's `resources` plus the targets' `resources`, and a Pod count of 1 + one per declared target).
3. **Secret `run-env`**: `GATEWAY_URL`, `PROXY_ID`, `MODEL_ID` (the provider-side model name), `THINKING_LEVEL`, `API_STYLE`, `CHALLENGE_ID`, `CHALLENGE_CONTEXT`, `OTLP_ENDPOINT` (the in-cluster collector, see system.md), `HTTP_PROXY`/`HTTPS_PROXY` (the egress proxy; passed to the sandbox, `NO_PROXY` empty), and for each declared target `TARGET_<NAME>_HOST` (the target Service ClusterIP) and `TARGET_<NAME>_PORT`. No model key and no Netra key.
4. **NetworkPolicy** `agent-isolation`:
   - ingress: from Pods in namespace `harness` with label `app=worker`, port 8080 only;
   - egress: to Pods labeled `app=gateway`, `app=otel-collector` and `app=egress-proxy` in `harness` on their ports; **no DNS egress** (the Pod's env and `hostAliases` carry ClusterIPs for those three services, and the proxy resolves names on the tools' behalf); to Pods labeled `app=target` in the same namespace on the ports declared in `benchmark.yaml`; and the spec's `egress.hosts` entries (resolved to IPs at run start, as CIDR rules).
5. **NetworkPolicy** `target-isolation` (selects `app=target` Pods): ingress from Pods labeled `app=agent` in the same namespace on the declared target ports only; egress **deny all** (no internet, no cluster, and no other run can reach them).
6. **Targets** (when `benchmark.yaml` declares `targets`): one Pod (`app=target`, `target=<name>`) and one ClusterIP Service per entry, image at the pinned digest, `restartPolicy: Always`, non-root, env from the spec, resources from the spec. Targets are created before the agent and inherit the same per-run namespace cleanup.
7. **Job `agent`**: `backoffLimit: 0`, `activeDeadlineSeconds: timeoutSeconds`, `ttlSecondsAfterFinished` as a safety net, one Pod labeled `app=agent` from `image@digest`, `envFrom: run-env`, `automountServiceAccountToken: false`, non-root, read-only root filesystem except a writable `/work` emptyDir, resource requests = limits, `terminationGracePeriodSeconds: 30` so the agent can flush traces on SIGTERM.

The worker names everything deterministically from the run id so a retry finds existing objects (idempotent create: "already exists" is success).

## Sequence (run processor)

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> starting: worker claims
  starting --> running: agent accepts run
  starting --> error: image pull or start failure
  running --> done: result stored
  running --> error: agent error
  running --> timeout: deadline
  queued --> cancelled: removed from queue
  starting --> cancelled
  running --> cancelled
  done --> [*]
  error --> [*]
  timeout --> [*]
  cancelled --> [*]
```

```
mark starting (queued→starting)
create namespace, quota, policies
create target Services + Pods; wait for each readiness                [deadline: 5m, covers image pull]
read target Service ClusterIPs; create Secret with TARGET_* env
SET proxy:<id> in Redis (TTL = timeout + 5m)
create Job
wait for Pod Running + Ready (readiness = GET /healthz on 8080)     [deadline: 5m, covers image pull]
SET egress:<podIP> in Redis {runId, domains} (TTL = timeout + 5m)   [lets the proxy authorize this Pod]
POST  http://<podIP>:8080/run {prompt}
mark running (starting→running)
loop every 2s: check cancel_requested, deadline, GET /state
   done  → GET /result → store → mark done
   error → store error → mark error
finally:
   DEL proxy id and egress:<podIP>
   delete namespace (graceful: SIGTERM, 30s) — removes the agent Job and all target Pods/Services
   record terminal state if not already set
```

Pod IP is read from the Pod status; the worker talks to the Pod IP directly (no per-run Service), which the NetworkPolicy ingress rule allows.

## Agent protocol (base image)

Preserved from the existing agent, over HTTP on `:8080`:

| Endpoint | Behaviour |
|---|---|
| `GET /healthz` | 200 once the pi session and extensions are bound |
| `POST /run {prompt}` | starts the single session; 409 if already started |
| `GET /state` | `{status: idle\|running\|done\|error, error?}` |
| `GET /result` | the benchmark extension's result JSON once `done` |

**Result envelope** (my call): `GET /result` returns `{success: boolean, score?: number, flag?: string, details?: object, traceId?: string}`. The worker validates it with zod and stores it as `runs.result`; the UI renders by the benchmark's `result.kind` (`flag` shows `flag`/`success`, `score` shows `score`, `custom` shows `details` as JSON). `trace_url` is built by the backend from `traceId` and a configured Netra base URL; the agent never builds links.

**Where the agent code comes from** (my call): `agent/` is copy-and-adapt, not a rewrite. Start from `src/agent/*` and `src/extensions/observability/` as they are at `main` (`git show main:<path>`), drop `/register` and the results-posting path, add `GET /result` and the `run-env` reading, and pin the same `@earendil-works/pi-coding-agent` version that `main`'s `package-lock.json` resolves. Re-verify the `models.json`-based provider setup against the pinned version's docs when implementing.

The agent stays one-session-per-process; stdout stays clean for protocol output, logs go to stderr. Its model config is generated at start from `run-env` into the `models.json` pi expects (base URL = `GATEWAY_URL`, API key = `PROXY_ID`). `session_start` fires after `bindExtensions()`, as before. The agent has **no** `/register` and calls nothing in the backend.

## Tool sandbox (required)

The model's tools never run in the agent host's own context. The agent host process (pi session, extensions, span export) keeps the Pod's env and memory; every command the model runs through its shell tool executes inside a sandbox (bubblewrap) started by the host.

```mermaid
flowchart LR
  subgraph Pod["agent Pod"]
    H["agent host: pi session, extensions, env, span export"]
    subgraph SB["bubblewrap sandbox"]
      T["model's shell tool, empty env"]
    end
  end
  H -->|"spawn per command"| T
  T -.->|"cannot see"| H
  T -->|"/work read-write"| W[("/work emptyDir")]
  H -->|model calls| GW[gateway]
  T -->|"only allowed destinations"| X["spec egress targets"]
```

Why: stops models exploring files they have no business reading (the agent's code and extensions, the environment, `/proc` of the host, other benchmark assets, expected answers), keeps secrets in the host out of the model's reach, and keeps results honest.

Requirements:
- **Environment:** the sandboxed process starts with a cleared environment and only the variables the benchmark spec lists for tools, plus the run's `TARGET_<NAME>_HOST`/`TARGET_<NAME>_PORT` values so tools can reach the benchmark's targets.
- **Filesystem:** read-only root restricted to what tools need (shell, standard tools, the challenge's files at the paths its spec names); `/app`, the extension sources and any answer material are not mounted; `/work` is the only writable path, backed by an emptyDir.
- **Processes:** own PID namespace and a fresh `/proc`, so the host's `environ` and memory are unreadable; die-with-parent so nothing outlives a run.
- **Network:** the sandbox shares the Pod's network, and bubblewrap cannot filter by destination, so the enforcement is outside it: the NetworkPolicy leaves only the gateway, the collector, the egress proxy and the benchmark's own target Pods reachable (targets on their declared ports), and the proxy applies the benchmark's `egress.domains`. `HTTP_PROXY`/`HTTPS_PROXY` in the sandbox are a convenience for `curl` and similar; bypassing them (IP literals, custom resolvers) finds no route. A benchmark that needs no network may ask for `unshare-net` in its spec.
- **Deliverable in `agent/`:** the shell tool of the pi session is replaced (extension override) with a sandboxed executor. Check the installed pi docs for how built-in tools are overridden before building.

Kubernetes constraints to settle during the build (my analysis, not yet verified on a node):
- bubblewrap needs unprivileged user namespaces. The `RuntimeDefault` seccomp profile and `restricted` Pod Security usually block them. Options: a `Localhost` seccomp profile that allows `clone`/`unshare` with `CLONE_NEWUSER` (still allowed by the `restricted` profile), or Kubernetes user namespaces (`hostUsers: false`).
- Containers still run non-root with all capabilities dropped and no privilege escalation; the sandbox is a second layer, not a replacement for the Pod's own restrictions.
- If a benchmark's tools cannot run under the sandbox, the fallback is a stronger runtime (gVisor or Kata via `RuntimeClass`), not removing the sandbox.

## Failure handling

| Event | Behaviour |
|---|---|
| Target not ready | readiness deadline missed → run `error` ("target <name> not ready", with the probe status); namespace deleted |
| Image pull fails | Pod `ImagePullBackOff` past the 5m start deadline → run `error` ("image pull failed", with the pull message); namespace deleted |
| Agent crashes | Job fails (`backoffLimit: 0`) → run `error` with last log lines (bounded size) |
| Run deadline | Kubernetes kills the Pod; the worker records `timeout` |
| Worker dies mid-run | BullMQ stalls the job; the next worker re-attaches to namespace/Job by name and continues polling; after one resume it fails the run |
| Cancel | namespace deleted; run `cancelled` |
| Backend restart with queued work | Postgres + Redis persist; nothing is lost |
| Leaked namespaces | a periodic sweep (`harness/run` label) deletes namespaces whose run is terminal or unknown, older than a grace period |

## Concurrency and capacity

Per-benchmark concurrency from the spec. A global cap (`MAX_CONCURRENT_RUNS`, default from node capacity) is enforced with a shared semaphore in Redis so the sum across queues cannot overcommit the single node. Quota rejections surface as a `starting` retry with backoff, not a failure.

## Local development

`k3d` for the cluster pieces, driven by **Tilt** for the inner loop. The Tiltfile (at the repo root) applies the `deploy/` Kustomize local overlay to the k3d cluster and watches the long-lived harness services — api, worker, gateway, frontend, egress-proxy, otel-collector, Postgres, Redis — rebuilding images into k3d (`k3d image import`) and live-reloading on change, with port-forwards for the UI and API. Replaces the manual `docker build` → `k3d image import` → `kubectl apply -k` → rollout cycle.

Tilt does **not** manage the per-run path: `run-<id>` namespaces, agent Jobs, target Pods/Services and NetworkPolicies are created dynamically by the worker, so they stay outside Tilt. A dummy benchmark image that "solves" a trivial challenge exercises the path without spending model credits; a fake OpenAI-compatible server stands in for a provider behind the gateway.
