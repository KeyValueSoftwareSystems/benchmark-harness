# LLM Gateway

`gateway/` is a small Node service and the only path from agent Pods to an LLM provider. It holds no state of its own: proxy ids live in Redis, connections in Postgres.

## Inputs the agent sees

- Base URL: `http://gateway.harness.svc:<port>`, with whatever path suffix the provider SDK appends (`/v1/chat/completions`, `/v1/messages`). There is no style prefix: the gateway picks the upstream auth scheme from the proxy record's `apiStyle`, and the agent's generated `models.json` sets the matching provider type.
- API key: the proxy id, sent the way the provider's SDK sends a key: `Authorization: Bearer <id>` (OpenAI-style) or `x-api-key: <id>` (Anthropic-style). The agent's generated `models.json` sets it as an ordinary key, so no agent code change is needed beyond reading the Secret.

## Proxy id

- 128-bit random, URL-safe. Stored as Redis `proxy:<id>` → `{runId, connectionId, apiStyle}` with an expiry of the run timeout plus a margin.
- Created by the worker at run start, deleted in the run's `finally`. One id per run.
- The gateway never caches a decision beyond one request: each call does a Redis lookup and checks that the run is still `running` or `starting` in Postgres (a short in-memory cache of the run state, ≤5s, is allowed).

## Request handling

```mermaid
flowchart TD
  A[Agent request with proxy id as key] --> B{id in Redis and run active?}
  B -- no --> X401[401 generic]
  B -- yes --> C[Load connection, decrypt key]
  C --> D[Resolve host, check against blocked ranges]
  D -- blocked --> X502[502 refused]
  D -- ok --> E[Connect to the exact resolved IP, original SNI]
  E --> F[Forward with real key, stream response back]
  F --> G[Agent receives SSE or chunked body]
```

1. Extract the id from `Authorization` or `x-api-key`; look it up. Unknown, expired, or run not active → `401` with a generic body.
2. Load the connection from Postgres by id (cached briefly, invalidated on key change via a short TTL), decrypt the key with the master key (fetched from AWS Secrets Manager at start).
3. Determine the target: connection `base_url` + the request path (the gateway strips its own prefix). Style is taken from the connection (`openai` or `anthropic`) and used to choose which auth header to send upstream (`Authorization: Bearer <realKey>` vs `x-api-key: <realKey>` plus `anthropic-version` passthrough).
4. **Host check** (below), then forward the request body and allowed headers, **streaming** the response back unchanged (SSE and chunked). Hop-by-hop headers and the incoming auth header are dropped; the real key is only ever in the upstream request.
5. Errors from the provider are passed through with their status and body (redacted of anything key-shaped). Gateway-originated failures use `502` or `504`.

## Host check

At connect time, not at save time (so DNS tricks cannot bypass it):

- Resolve the hostname; reject if any answer is loopback, private (RFC1918, ULA), link-local, CGNAT, multicast, the cloud metadata addresses (169.254.169.254, fd00:ec2::254), or inside the cluster pod/service CIDRs.
- Connect to the exact resolved IP (custom `lookup`/connect in undici) while sending the original hostname for SNI and `Host`; do not re-resolve.
- HTTPS only for `custom` connections; certificates validated normally. Redirects are not followed.
- Exception for KV LiteLLM: the platform-configured LiteLLM base URL (gateway config) is allowed to resolve to a private address and, if configured that way, to use plain `http://`. The exception applies only to that exact origin, never to user-supplied URLs.
- Model listing (`GET /connections/:id/models`) runs in the backend through the same shared host-check module and the same exception, so it cannot be used to probe internal hosts.

## Limits

Request body size cap (default 10 MB), upstream timeout aligned with the run deadline, per-id concurrency cap (default 8). No spend tracking: LiteLLM owns budgets; token usage recording is out of scope for v1 (open question 5).

## What it does not protect

It protects the LLM call path. A hostile agent could still try other hosts; NetworkPolicy (deny-all except the gateway and spec `egress`) is the control for that.

## Logging

Logs `{runId, connectionId, status, durationMs, bytes}` per request. Never logs headers or bodies. Redaction of key-shaped strings applies to all error output.

## Testing

Unit: host check (private ranges, rebinding via mocked resolver), id lookup states, header rewriting. Integration: a fake OpenAI-style and Anthropic-style upstream with streaming (including client abort), expiry and revocation mid-stream.
