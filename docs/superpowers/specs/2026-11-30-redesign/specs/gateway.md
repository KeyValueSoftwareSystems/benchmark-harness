# LLM Gateway

`gateway/` is a small Node service and the only path from agent Pods to KV LiteLLM. It holds no state of its own: proxy ids live in Redis, and the upstream target and key come from gateway config (one static LiteLLM key in a Secret). It never reads Postgres and never handles per-user keys.

## Configuration

- `LITELLM_BASE_URL`: platform-configured KV LiteLLM origin (may be an internal address and, if configured that way, plain `http://`).
- `LITELLM_API_KEY`: the one static LiteLLM API key, from a gateway-only Secret. Never exposed to the backend, API responses, run Pods or logs.

Base URL normalization happens once at startup: strip trailing slashes and a single trailing `/v1`, keeping `scheme://host[:port]` plus any path prefix, so the URL never ends in `/v1`. The gateway appends the canonical `/v1/...` endpoint per request (avoiding `/v1/v1/...`).

At startup the gateway rejects a base URL that resolves to cloud metadata ranges (169.254.169.254, fd00:ec2::254); private internal addresses are allowed because this is the platform's own LiteLLM origin. Certificates are validated normally and redirects are not followed.

## Inputs the agent sees

- Base URL: `http://gateway.harness.svc:<port>`, with whatever path suffix the provider SDK appends (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`). There is no style prefix: the gateway picks the upstream auth scheme from the proxy record's API type, and the agent's generated `models.json` sets the matching pi provider type (`openai-completions`, `openai-responses` or `anthropic-messages`).
- API key: the proxy id, sent the way the provider's SDK sends a key: `Authorization: Bearer <id>` (OpenAI-style) or `x-api-key: <id>` (Anthropic-style). The agent's generated `models.json` sets it as an ordinary key, so no agent code change is needed beyond reading the Secret.

## Proxy id

- 128-bit random, URL-safe. Stored as Redis `proxy:<id>` → `{runId, modelName, apiType, maxCalls}` with an expiry of the run timeout plus the startup allowance plus a margin. `modelName` is the LiteLLM model id the run was created for; `apiType` is the exact pi type from the catalog entry.
- Created by the worker at run start, deleted in the run's `finally`. One id per run. A per-id call counter lives alongside the record (`proxy:<id>:calls`, same TTL).
- The gateway never caches a decision beyond one request: each call does a Redis lookup. Run activity is bounded by the worker deleting the id and by the TTL; a crashed worker's id expires within the timeout.

## Request handling

```mermaid
flowchart TD
  A[Agent request with proxy id as key] --> B{id in Redis?}
  B -- no --> X401[401 generic]
  B -- yes --> C{allowed path for apiType?<br/>call cap not exceeded?}
  C -- no --> X403[403 generic]
  C -- yes --> D{body model == proxy modelName?}
  D -- no --> X403b[403 generic]
  D -- yes --> E[Count call; build upstream URL from LITELLM_BASE_URL]
  E --> F[Forward with static LITELLM_API_KEY, stream back]
  F --> G[Agent receives SSE or chunked body]
```

1. Extract the id from `Authorization` or `x-api-key`; look it up. Unknown or expired → `401` with a generic body.
2. **Path check:** only the chat endpoint(s) the agent needs for the proxy's `apiType` are allowed — `POST /v1/chat/completions` for `openai-completions`, `POST /v1/responses` for `openai-responses`, `POST /v1/messages` for `anthropic-messages`. The incoming path may carry or omit the leading `/v1` (SDKs differ), but nothing else is accepted: other LiteLLM endpoints (e.g. management endpoints) and other methods get a generic `403`.
3. **Call cap:** increment `proxy:<id>:calls` atomically; if it exceeds `maxCalls` (default 200, configurable), return `429` with `Retry-After` (the id's remaining lifetime, since the cap never resets) and do not forward. This bounds what a leaked proxy id can spend.
4. **Model check:** parse the JSON body (within the size cap) and require its `model` field to equal the proxy record's `modelName`; a different model (for example a more expensive one) gets a generic `403` and is not forwarded. Fields that would make LiteLLM use another model or upstream (`*fallbacks`, `api_base`, `api_key`, `base_url`, `model_list`, `user_config`, `mock_response`) are refused the same way. The body is forwarded re-serialised, so LiteLLM reads exactly what was checked.
5. Build the upstream URL: the normalized `LITELLM_BASE_URL` plus the **canonical** path from step 2 (always `/v1/...`). Send the static key as `Authorization: Bearer <LITELLM_API_KEY>` for OpenAI-style paths or `x-api-key: <LITELLM_API_KEY>` for `/v1/messages`, plus `anthropic-version` passthrough where applicable.
6. Forward the request body and allowed headers, **streaming** the response back unchanged (SSE and chunked). Hop-by-hop headers and the incoming proxy-id auth header are dropped; the LiteLLM key is only ever in the upstream request.
7. Errors from LiteLLM are passed through with their status and body (redacted of anything key-shaped). Gateway-originated failures use `502` or `504`; an upstream redirect is a `502` and is never passed to the agent. Only an allowlist of response headers is returned.

## Limits

Request body size cap (default 10 MB), upstream timeout equal to the proxy id's remaining lifetime, per-id concurrency cap (default 8), and the per-run call cap above (`maxCalls`, default 200). The gateway does not track spend: LiteLLM owns budgets, and token/cost totals come from pi in the agent's result envelope, not from parsing gateway traffic.

## Restarts and draining

Every model call goes through the gateway, so a deploy or crash would otherwise cut off streaming calls for every run at once. On shutdown (SIGTERM):

- stop accepting new connections and fail new requests with `503` + `Retry-After` so the SDK retries;
- let in-flight requests and open streams finish, up to a drain limit (default 30s, below the Pod's `terminationGracePeriodSeconds`);
- after the drain limit, close remaining connections normally. `preStop` / readiness gating stops the Pod receiving traffic before shutdown begins.

The agent retries a failed model call a few times (pi/provider retry setting, with jittered backoff and respect for `Retry-After`). If a call still fails, the agent reports error and the run is marked `error`, never a scored model failure — gateway-caused failures are not attributed to the model. Tests: an in-flight SSE stream is allowed to finish during drain; a request during drain receives `503` and succeeds on retry; an unrecoverable failure ends as `error`.

## What it does not protect

It protects the LLM call path. A hostile agent could still try other hosts; NetworkPolicy (deny-all except the gateway, collector, egress-proxy and declared targets) is the control for that.

## Logging

Logs `{runId, modelName, status, durationMs, bytes}` per request. Never logs headers or bodies. Redaction of key-shaped strings applies to all error output.

## Testing

Unit: id lookup states, header rewriting, path allowlist per `apiType`, model mismatch, call cap (`429`), base-URL normalization and joining (`/v1` and non-`/v1`, with and without a path prefix), startup config validation. Integration: fake LiteLLM OpenAI-completions, OpenAI-responses and Anthropic-messages upstreams with streaming (including client abort), expiry and revocation mid-stream, graceful drain during a deploy, and retry after a `503`.
