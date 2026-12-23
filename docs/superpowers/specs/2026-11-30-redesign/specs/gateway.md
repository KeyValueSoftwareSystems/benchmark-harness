# LLM Gateway

`gateway/` is a small Node service and the only path from agent Pods to an LLM provider. It holds no state of its own: proxy ids live in Redis, connections in Postgres.

## Inputs the agent sees

- Base URL: `http://gateway.harness.svc:<port>`, with whatever path suffix the provider SDK appends (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`). There is no style prefix: the gateway picks the upstream auth scheme from the proxy record's exact API type, and the agent's generated `models.json` sets the matching pi provider type (`openai-completions`, `openai-responses` or `anthropic-messages`).
- API key: the proxy id, sent the way the provider's SDK sends a key: `Authorization: Bearer <id>` (OpenAI-style) or `x-api-key: <id>` (Anthropic-style). The agent's generated `models.json` sets it as an ordinary key, so no agent code change is needed beyond reading the Secret.

## Proxy id

- 128-bit random, URL-safe. Stored as Redis `proxy:<id>` → `{runId, connectionId, modelName, apiType, maxCalls}` with an expiry of the run timeout plus the startup allowance plus a margin. `modelName` is the provider-side model id the run was created for; `apiType` is the exact pi type.
- Created by the worker at run start, deleted in the run's `finally`. One id per run. A per-id call counter lives alongside the record (`proxy:<id>:calls`, same TTL).
- The gateway never caches a decision beyond one request: each call does a Redis lookup and checks that the run is still `running` or `starting` in Postgres (a short in-memory cache of the run state, ≤5s, is allowed).

## Request handling

```mermaid
flowchart TD
  A[Agent request with proxy id as key] --> B{id in Redis and run active?}
  B -- no --> X401[401 generic]
  B -- yes --> C{allowed path for apiType?<br/>call cap not exceeded?}
  C -- no --> X403[403 generic]
  C -- yes --> D{body model == proxy modelName?}
  D -- no --> X403b[403 generic]
  D -- yes --> E[Count call; load connection, decrypt key]
  E --> F[Resolve host, check against blocked ranges]
  F -- blocked --> X502[502 refused]
  F -- ok --> G[Connect to exact resolved IP, original SNI]
  G --> H[Forward to base_url + canonical path with real key, stream back]
  H --> I[Agent receives SSE or chunked body]
```

1. Extract the id from `Authorization` or `x-api-key`; look it up. Unknown, expired, or run not active → `401` with a generic body.
2. **Path check:** only the chat endpoint(s) the agent needs for the proxy's `apiType` are allowed — `POST /v1/chat/completions` for `openai-completions`, `POST /v1/responses` for `openai-responses`, `POST /v1/messages` for `anthropic-messages`. The incoming path may carry or omit the leading `/v1` (SDKs differ), but nothing else is accepted: other provider endpoints (e.g. LiteLLM's management endpoints) and other methods get a generic `403`.
3. **Call cap:** increment `proxy:<id>:calls` atomically; if it exceeds `maxCalls` (default 200, configurable), return `429` with `Retry-After` and do not forward. This bounds what a leaked proxy id can spend.
4. **Model check:** parse the JSON body (within the size cap) and require its `model` field to equal the proxy record's `modelName`; a different model (for example a more expensive one) gets a generic `403` and is not forwarded.
5. Load the connection from Postgres by id (cached briefly, invalidated on key change via a short TTL), decrypt the key with the master key (fetched from AWS Secrets Manager at start).
6. Determine the upstream URL: the connection's normalized `base_url` plus the **canonical** path from step 2 (always `/v1/...`). The auth scheme follows `apiType`: `Authorization: Bearer <realKey>` or `x-api-key: <realKey>` plus `anthropic-version` passthrough.
7. **Host check** (below), then forward the request body and allowed headers, **streaming** the response back unchanged (SSE and chunked). Hop-by-hop headers and the incoming auth header are dropped; the real key is only ever in the upstream request.
8. Errors from the provider are passed through with their status and body (redacted of anything key-shaped). Gateway-originated failures use `502` or `504`.

## Base URL normalization

Providers (and users) differ on whether a base URL includes `/v1` (`https://api.openai.com/v1` vs `https://api.openai.com`, LiteLLM often ends in `/v1`). Joining that with the SDK's `/v1/...` path naively would produce `/v1/v1/chat/completions`.

- On `POST /connections` (and key updates/replacements that carry a URL), the backend normalizes `custom` base URLs: strip trailing slashes and a single trailing `/v1`, keep `scheme://host[:port]` plus any remaining path prefix (e.g. `https://host/llm`). The saved `base_url` therefore never ends in `/v1`.
- The gateway always appends the canonical `/v1/...` endpoint from step 2 to that normalized base. Incoming `/v1/v1/...` or arbitrary paths are rejected by the path check.
- Tests cover OpenAI-completions, OpenAI-responses and Anthropic-messages upstreams, each with a saved base URL with and without `/v1` and with and without a path prefix.

## Host check

At connect time, not at save time (so DNS tricks cannot bypass it):

- Resolve the hostname; reject if any answer is loopback, private (RFC1918, ULA), link-local, CGNAT, multicast, the cloud metadata addresses (169.254.169.254, fd00:ec2::254), or inside the cluster pod/service CIDRs.
- Connect to the exact resolved IP (custom `lookup`/connect in undici) while sending the original hostname for SNI and `Host`; do not re-resolve.
- HTTPS only for `custom` connections; certificates validated normally. Redirects are not followed.
- Exception for KV LiteLLM: the platform-configured LiteLLM base URL (gateway config) is allowed to resolve to a private address and, if configured that way, to use plain `http://`. The exception applies only to that exact origin, never to user-supplied URLs.
- Model listing (`GET /connections/:id/models`) runs in the backend through the same shared host-check module and the same exception, so it cannot be used to probe internal hosts.

## Limits

Request body size cap (default 10 MB), upstream timeout aligned with the run deadline, per-id concurrency cap (default 8), and the per-run call cap above (`maxCalls`, default 200). The gateway does not track spend: LiteLLM owns budgets, and token/cost totals come from pi in the agent's result envelope, not from parsing gateway traffic.

## Restarts and draining

Every model call goes through the gateway, so a deploy or crash would otherwise cut off streaming calls for every run at once. On shutdown (SIGTERM):

- stop accepting new connections and fail new requests with `503` + `Retry-After` so the SDK retries;
- let in-flight requests and open streams finish, up to a drain limit (default 30s, below the Pod's `terminationGracePeriodSeconds`);
- after the drain limit, close remaining connections normally. `preStop` / readiness gating stops the Pod receiving traffic before shutdown begins.

The agent retries a failed model call a few times (pi/provider retry setting, with jittered backoff and respect for `Retry-After`). If a call still fails, the agent reports error and the run is marked `error`, never a scored model failure — gateway-caused failures are not attributed to the model. Tests: an in-flight SSE stream is allowed to finish during drain; a request during drain receives `503` and succeeds on retry; an unrecoverable failure ends as `error`.

## What it does not protect

It protects the LLM call path. A hostile agent could still try other hosts; NetworkPolicy (deny-all except the gateway and spec `egress`) is the control for that.

## Logging

Logs `{runId, connectionId, status, durationMs, bytes}` per request. Never logs headers or bodies. Redaction of key-shaped strings applies to all error output.

## Testing

Unit: host check (private ranges, rebinding via mocked resolver), id lookup states, header rewriting, path allowlist per `apiType`, model mismatch, call cap (`429`), base-URL normalization and joining (`/v1` and non-`/v1`, with and without a path prefix). Integration: fake OpenAI-completions, OpenAI-responses and Anthropic-messages upstreams with streaming (including client abort), expiry and revocation mid-stream, graceful drain during a deploy, and retry after a `503`.
