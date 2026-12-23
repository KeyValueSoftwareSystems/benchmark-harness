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
  p -->|"OTLP spans"| ot[otel-collector]
  p -.->|"phase 2: egress"| px[egress-proxy]
  px -.->|"phase 2: egress.domains only"| web[allowed sites]
  p -->|"egress, spec allowlist only"| ex[extra hosts]
  p -->|"declared target ports only"| t
```

All in namespace `run-<runId>` (full UUID, lowercase), created by the worker:

1. **Namespace** with labels `harness/run=<runId>`, `harness/benchmark=<name>`, `harness/owner=<userId hash>` and Pod Security `restricted` enforced.
2. **ResourceQuota** (CPU/memory matching the spec's `resources` plus the targets' `resources`, and a Pod count of 1 + one per declared target).
3. **Secret `run-env`**: `GATEWAY_URL`, `PROXY_ID`, `MODEL_CONFIG` (JSON: provider model name, exact pi API type, thinking level, price, context window, max output tokens), `CHALLENGE_ID`, `CHALLENGE_CONTEXT` (never the expected answer), `OTLP_ENDPOINT` (the in-cluster collector), and for each declared target `TARGET_<NAME>_HOST` (the target Service ClusterIP) and `TARGET_<NAME>_PORT`. In phase 2 it also carries `HTTP_PROXY`/`HTTPS_PROXY` (the egress proxy, `NO_PROXY` empty). No model key, no Netra key, and no expected answer.
4. **NetworkPolicy** `agent-isolation`:
   - ingress: from Pods in namespace `harness` with label `app=worker`, port 8080 only;
   - egress: to Pods labeled `app=gateway` and `app=otel-collector` in `harness` on their ports (in phase 2 also `app=egress-proxy`); **no DNS egress** (the Pod's env and `hostAliases` carry ClusterIPs for those services); to Pods labeled `app=target` in the same namespace on the ports declared in `benchmark.yaml`; and the spec's `egress.hosts` entries (resolved to IPs at run start, as CIDR rules).
5. **NetworkPolicy** `target-isolation` (selects `app=target` Pods): ingress from Pods labeled `app=agent` in the same namespace on the declared target ports only; egress **deny all** (no internet, no cluster, and no other run can reach them).
6. **Targets** (when `benchmark.yaml` declares `targets`): one Pod (`app=target`, `target=<name>`) and one ClusterIP Service per entry, image at the pinned digest, `restartPolicy: Always`, non-root, env from the spec, resources from the spec. Targets are created before the agent and inherit the same per-run namespace cleanup.
7. **Job `agent`**: `backoffLimit: 0`, `activeDeadlineSeconds: timeoutSeconds + 300` (a backstop: startup allowance plus the model timer), `ttlSecondsAfterFinished` as a safety net, one Pod labeled `app=agent` from `image@digest`, `envFrom: run-env`, `automountServiceAccountToken: false`, non-root, read-only root filesystem except a writable `/work` emptyDir, resource requests = limits, `terminationGracePeriodSeconds: 30` so the agent can flush traces on SIGTERM.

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
create target Services + Pods; wait for each readiness                [deadline: 5m; poll checks cancel_requested]
read target Service ClusterIPs; create Secret with TARGET_* and MODEL_CONFIG
SET proxy:<id> in Redis {runId, connectionId, modelName, apiType, maxCalls}
                                                (TTL = timeout + 5m + margin)
create Job (activeDeadlineSeconds = timeout + 5m)
wait for Pod Running + Ready (readiness = GET /healthz on 8080)     [deadline: 5m; poll checks cancel_requested]
check cancel_requested once more → if set, cleanup and mark cancelled [never prompts the model]
POST  http://<podIP>:8080/run {prompt}
mark running (starting→running); start the model timer               [timeoutSeconds measured from here]
SET egress:<podIP> in Redis {runId, domains}                         [phase 2 only; same TTL]
loop every 2s: check cancel_requested, model deadline, GET /state
   done  → GET /result → compare submission with Postgres answer
         → store result (with turns, tokens, cost) → mark done
   error → store error → mark error
   model deadline passed → mark timeout
finally:
   DEL proxy id (and egress:<podIP> in phase 2)
   delete namespace (graceful: SIGTERM, 30s; lets the agent flush traces) — removes the agent Job and all target Pods/Services
   record terminal state if not already set
```

Startup (image pull and Pod start) is bounded by a 5-minute allowance and does **not** count against `timeoutSeconds`: the model timer starts when the run becomes `running`. The Kubernetes `activeDeadlineSeconds` is only a backstop at `timeoutSeconds` plus that allowance. All TTLs (proxy id, and egress mapping in phase 2) are sized to the same total plus a margin.

Pod IP is read from the Pod status; the worker talks to the Pod IP directly (no per-run Service), which the NetworkPolicy ingress rule allows.

## Agent protocol (base image)

Preserved from the existing agent, over HTTP on `:8080`:

| Endpoint | Behaviour |
|---|---|
| `GET /healthz` | 200 once the pi session and extensions are bound |
| `POST /run {prompt}` | starts the single session; 409 if already started |
| `GET /state` | `{status: idle\|running\|done\|error, error?}` |
| `GET /result` | the benchmark extension's result JSON once `done` |

**Result envelope** (my call): `GET /result` returns `{submission?: string, score?: number, details?: object, turns: number, durationMs: number, inputTokens: number, outputTokens: number, costUsd: number, traceId?: string}`. The expected answer is **not** in the agent: for `result.kind: flag` the extension returns what the model submitted as `submission`, and the worker compares it with the challenge's `answer` column in Postgres. The worker validates the envelope with zod and stores `result = {success, flag? (the submitted answer when it matched), score?, details?, turns, durationMs, inputTokens, outputTokens, costUsd}` as `runs.result`, and saves turns, duration, tokens and cost as columns on `runs`. The UI renders by `result.kind` (`flag` shows `flag`/`success`, `score` shows `score`, `custom` shows `details` as JSON). Usage and cost come from pi (using the price in `MODEL_CONFIG`); the gateway does not parse them. `trace_url` is built by the backend from `traceId` and the configured Netra base URL; the agent never builds links. The UI shows the trace link (owner/admin) but no waterfall chart in the first release.

**Where the agent code comes from** (my call): `agent/` is copy-and-adapt, not a rewrite. Start from `src/agent/*` and `src/extensions/observability/` as they are at `main` (`git show main:<path>`), drop `/register` and the results-posting path, add `GET /result` and the `run-env` reading, and pin the same `@earendil-works/pi-coding-agent` version that `main`'s `package-lock.json` resolves. Re-verify the `models.json`-based provider setup against the pinned version's docs when implementing.

The agent stays one-session-per-process; stdout stays clean for protocol output, logs go to stderr. Its model config is generated at start from `run-env` into the `models.json` pi expects: base URL = `GATEWAY_URL`, API key = `PROXY_ID`, provider type = the exact pi type from `MODEL_CONFIG` (`openai-completions`, `openai-responses` or `anthropic-messages`), and price (input, output, cache read, cache write), context window, max output tokens and thinking level from `MODEL_CONFIG`. `session_start` fires after `bindExtensions()`, as before. The agent has **no** `/register` and calls nothing in the backend.

## Tool sandbox (required)

The model's tools never run in the agent host's own context. The agent host process (pi session, extensions, env) keeps the Pod's env and memory; **every** tool the model can call — the shell tool and pi's built-in `read`, `write` and `edit` — runs inside a sandbox (bubblewrap) started by the host, or is disabled/replaced so it cannot run in the host.

```mermaid
flowchart LR
  subgraph Pod["agent Pod"]
    H["agent host: pi session, extensions, env"]
    subgraph SB["bubblewrap sandbox"]
      T["model-facing tools (allowed list), empty env"]
    end
  end
  H -->|"spawn per tool call"| T
  T -.->|"cannot see"| H
  T -->|"/work read-write"| W[("/work emptyDir")]
  H -->|model calls| GW[gateway]
  T -->|"only allowed destinations"| X["spec egress targets"]
```

Why: stops models exploring files they have no business reading (the agent's code and extensions, the environment, `/proc` of the host, other benchmark assets, expected answers), keeps secrets in the host out of the model's reach, and keeps results honest.

Requirements:
- **Tool allowlist:** pi's built-in `read`, `write` and `edit` run in the agent process by default and are outside any shell sandbox. Left alone, a model could use `read` to open `/app` (extension code, any answer files baked into the image) or `/proc/self/environ` (which contains the proxy id), defeating the sandbox. Disable them or replace them with sandboxed equivalents, and expose only an explicit allowlist of tools (the sandboxed shell, plus sandboxed read/write/edit if a benchmark needs them). Test: a run where the model tries to read `/app` and `/proc/self/environ` (through any tool) fails.
- **Environment:** the sandboxed process starts with a cleared environment and only the variables the benchmark spec lists for tools, plus the run's `TARGET_<NAME>_HOST`/`TARGET_<NAME>_PORT` values so tools can reach the benchmark's targets.
- **Filesystem:** read-only root restricted to what tools need (shell, standard tools, the challenge's files at the paths its spec names); `/app`, the extension sources and any answer material are not mounted; `/work` is the only writable path, backed by an emptyDir.
- **Processes:** own PID namespace and a fresh `/proc`, so the host's `environ` and memory are unreadable; die-with-parent so nothing outlives a run.
- **Network:** the sandbox shares the Pod's network, and bubblewrap cannot filter by destination, so the enforcement is outside it: the NetworkPolicy leaves only the gateway, the collector and the benchmark's own target Pods reachable (targets on their declared ports); in phase 2 the egress proxy joins that list and applies `egress.domains`. `HTTP_PROXY`/`HTTPS_PROXY` in the sandbox (phase 2) are a convenience for `curl` and similar; bypassing them (IP literals, custom resolvers) finds no route. A benchmark that needs no network may ask for `unshareNet` in its spec.
- **Deliverable in `agent/`:** disable or replace pi's non-shell built-in tools and replace the shell tool with a sandboxed executor (extension override). Check the installed pi docs for how built-in tools are overridden/disabled before building.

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
| Run deadline | model timer (started at `running`) passes `timeoutSeconds` → worker records `timeout`; the Kubernetes backstop kills the Pod at `timeoutSeconds + 5m` |
| Run stuck in `queued` | the api saves the row then enqueues; if enqueue fails or Redis loses the job, the worker sweep (at start and every few minutes, job id = run id) finds the unfinished run with no queue job and enqueues it again |
| Worker dies mid-run (run `running`) | BullMQ stalls the job; the next worker reads the saved status. For `running` it **only polls** the existing Pod, collects the result (comparing against Postgres) and cleans up — it does not create objects, mint a new proxy id, or call `POST /run` again. After one resume the job fails the run |
| Worker dies mid-run (run `starting`) | the prompt was never accepted; the next worker deletes the namespace and marks the run `error` (no silent retry that could double-start) |
| Worker dies mid-run, no job | the sweep marks a `starting` or `running` run with no queue job as `error` |
| Cancel | checked while waiting for targets and the Pod, once more before `POST /run`, and on each poll; namespace deleted; run `cancelled` |
| Gateway restart / deploy | gateway stops taking new requests, drains open streams within a time limit; the agent retries a failed model call a few times; a run that still fails is marked `error`, never scored as a model failure |
| Backend restart with queued work | Postgres + Redis persist; nothing is lost |
| Leaked namespaces | a periodic sweep (`harness/run` label) deletes namespaces whose run is terminal or unknown, older than a grace period |

## Tests to include

- **Sandbox escape attempt:** the model tries to read `/app` and `/proc/self/environ` through every exposed tool (including `read`/`write`/`edit` if enabled) and fails; the proxy id is not visible.
- **Worker crash mid-run:** stop the worker process during a `running` run; the resumed worker finishes from the polling path without prompting again or creating a second proxy id. Same test with the run in `starting` expects `error` and a deleted namespace.
- **Stuck queued:** drop the BullMQ job after the run row is written; the sweep re-enqueues it and the run completes.
- **Cancel during startup:** set `cancel_requested` while the Pod is still starting; `POST /run` is never called and the run ends `cancelled`.
- **Timeout excludes startup:** with a slow image pull, the model still gets the full `timeoutSeconds` from the moment the run is `running`.

## Concurrency and capacity

Per-benchmark concurrency from the spec, enforced by the concurrency of that benchmark's BullMQ run queue. A global cap (`MAX_CONCURRENT_RUNS`, default from node capacity) is enforced by **counting runs that are `starting` or `running` in Postgres** (there is no separate Redis counter, so a crashed worker cannot leak a slot forever); the worker checks the count under a Postgres advisory lock before moving `queued → starting`, and if at the cap retries the job with a delay. Quota rejections surface as a `starting` retry with backoff, not a failure.

## Local development

`k3d` for the cluster pieces, driven by **Tilt** for the inner loop. The Tiltfile (at the repo root) applies the `deploy/` Kustomize local overlay to the k3d cluster and watches the long-lived harness services — api+worker (one process in phase 1), gateway, frontend, otel-collector, Postgres, Redis — rebuilding images into k3d (`k3d image import`) and live-reloading on change, with port-forwards for the UI and API. Egress-proxy joins in phase 2. Replaces the manual `docker build` → `k3d image import` → `kubectl apply -k` → rollout cycle.

Tilt does **not** manage the per-run path: `run-<id>` namespaces, agent Jobs, target Pods/Services and NetworkPolicies are created dynamically by the worker, so they stay outside Tilt. A dummy benchmark image that "solves" a trivial challenge exercises the path without spending model credits; a fake OpenAI-compatible server stands in for a provider behind the gateway.
