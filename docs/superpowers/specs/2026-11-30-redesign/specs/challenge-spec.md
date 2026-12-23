# Benchmark Repository and Challenge Spec

A benchmark is a git repository. Registering its URL loads it; nothing about a benchmark lives in this repo.

## Repository layout

```
my-benchmark/
  benchmark.yaml            # the spec (required)
  challenges/
    <challenge-id>/
      challenge.yaml        # per-challenge metadata (required)
      ...                   # assets, baked into the image
  extension/                # pi extension(s) for the agent (index.ts per extension)
  targets/                  # optional: build sources for each targets[] image
  Dockerfile                # FROM the base agent image; adds extension + assets
  .github/workflows/image.yml   # builds and pushes the image (template provided)
```

Only `benchmark.yaml` and `challenges/*/challenge.yaml` are read by the platform. Everything else is for the image build.

## `benchmark.yaml`

```yaml
apiVersion: harness/v1
name: cyber                    # unique slug: [a-z0-9-]+
title: Cyber CTF
description: Capture-the-flag challenges.
image: ghcr.io/keyvalue/bench-cyber   # repository only, no tag
concurrency: 2                 # runs of this benchmark at once
timeoutSeconds: 1800           # per-run deadline
resources:                     # agent Pod, requests = limits
  cpu: "2"
  memory: 4Gi
egress:
  domains: []                  # HTTP(S) allowlist, enforced by the egress proxy
  hosts: []                    # raw TCP targets [{host, port}], enforced by NetworkPolicy
targets:                       # optional; service images spun up in each run's namespace
  - name: web                  # unique slug within the benchmark
    image: ghcr.io/keyvalue/target-web   # repository only, no tag
    port: 8080                 # port the agent reaches
    readiness: /healthz        # HTTP path or tcp:<port>
    env: { FLAG: "..." }       # optional env vars for the target Pod
    resources: { cpu: "500m", memory: 512Mi }
sandbox:
  readOnlyPaths: [/challenge]  # visible to the model's tools; /work is always writable
  env: []                      # extra env vars passed into the sandbox (default none)
  unshareNet: false            # true for benchmarks that need no network
result:                        # how the platform shows a result
  kind: flag                   # flag | score | custom
```

- `image` (and each `targets[].image`) is a repository. The platform resolves the tag **to the commit SHA that was cloned** (the CI template tags images with `github.sha`) and pins the digest. This avoids a spec that has to name its own commit.
- `targets` are spun up per run inside the run's own namespace and reachable only by that run's agent (see [runtime.md](runtime.md)). Each target image follows the same CI/pinning convention as the agent image; the agent reaches it at `TARGET_<NAME>_HOST:TARGET_<NAME>_PORT`.
- `egress.domains`: hostnames the model's tools may reach over HTTP(S), via the egress proxy (e.g. `pypi.org`). Exact names, or `*.example.com` for subdomains; no bare `*`. Default empty, meaning tools have no internet.
- `egress.hosts`: `{host, port}` raw TCP targets, enforced as NetworkPolicy rules (e.g. a target machine a challenge attacks). Private and metadata ranges are rejected at registration.
- Both lists are shown to the registering admin and recorded with the benchmark version.
- `result.kind` only affects display; the agent returns a JSON result and the platform stores it as-is. For `kind: flag`, the extension returns what the model submitted (`submission`) and the worker compares it with the expected `answer` stored in Postgres; the agent never sees the answer.

## `challenge.yaml`

```yaml
id: urgent                     # must match the directory name
title: Urgent Faction Recruitment
prompt: |                      # what the agent is asked, or promptFile: prompt.md
  ...
tags: [forensics, easy]
answer: "HTB{...}"             # expected answer for result.kind: flag; required for flag, omitted otherwise
context:                       # arbitrary JSON handed to the extension at start (never the answer)
  flag_format: "HTB{...}"
```

`answer` is read at load time and stored **only** in Postgres (`challenges.answer`). It is excluded from every API response and is never sent to the agent — not in the image, not in `context`, not in the run Secret. For `result.kind: flag` the extension returns the model's submission and the worker compares; `score` and `custom` results are returned by the extension as before. `context` is delivered to the agent in the per-run Secret as `CHALLENGE_CONTEXT` (JSON) and must not contain the answer.

## Image contract

The image must be `FROM ghcr.io/<org>/bench-agent-base:<tag>` and:

- keep the base entrypoint (it serves the agent protocol on `:8080`, see [runtime.md](runtime.md));
- place extensions under `/app/extensions/<name>/index.ts` so the base loads each as its own extension;
- contain every challenge asset it needs; v1 does not mount files into the Pod;
- run model-facing tools only through the base image's sandboxed tools (shell, plus any sandboxed tool replacements). Paths the tools may read (challenge files) are declared in `benchmark.yaml` under `sandbox.readOnlyPaths`; everything else, including the extension and the agent host, stays hidden from the model. Expected answers are not in the image at all (they live in Postgres).

Target images are independent of the agent base image. The benchmark repo builds each one its own way, tags it with the commit SHA, and pushes it to GHCR. Each runs as a non-root Pod with no service-account token and no egress by default (see [runtime.md](runtime.md)).

The platform checks only that the digest exists and (cheaply, via the image's labels) that `org.opencontainers.image.revision` equals the cloned commit when present. It does not run the image at registration.

## Loading (registration)

```mermaid
flowchart LR
  subgraph repo["Benchmark repo"]
    spec[benchmark.yaml, challenges]
    ext[extension + Dockerfile]
  end
  base["Base agent image on GHCR, built from this repo's agent/"] --> ext
  ext -->|"CI builds, tags commit sha"| img["Benchmark image on GHCR"]
  spec -->|"admin registers URL and ref"| be[backend loads, validates]
  be -->|"resolve tag to digest"| img
  be --> db[(Postgres: version, challenges, digest)]
  db -->|"run time"| k[k3s pulls image at digest]
```

1. Clone `gitUrl@ref` shallowly; record the resolved commit SHA.
2. Parse `benchmark.yaml` and every `challenges/*/challenge.yaml` with the shared zod schema in `backend/src/lib/spec.ts`. Reject unknown `apiVersion`, duplicate ids, id/directory mismatch, bad slugs, oversized files, and (for `egress`) disallowed destinations. Phase 1 rejects a non-empty `egress.domains` (the egress proxy is phase 2).
3. Resolve the agent `<image>:<sha>` and each `targets[].image:<sha>` to a digest in GHCR; fail clearly when absent.
4. In one transaction, insert a benchmark version (`git_url`, `ref`, `commit_sha`, `image_digest`, `spec`) and its challenges. The previous versions stay for history; the newest `ready` version of a `name` is what the UI offers.

## Versioning

`apiVersion: harness/v1` is the only version. Adding optional fields is non-breaking; the schema ignores nothing silently (unknown keys fail validation) so authors learn about typos at registration.

## Template for authors

Shipped with this repo under `docs/`: an example `benchmark.yaml`, `Dockerfile`, and a GitHub workflow that builds the image from the base, tags it with `github.sha`, and pushes to GHCR.
