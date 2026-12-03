Benchmark Harness: Platform Plan (Auth, Users, Postgres, BYOK)Status: updated after the design call and the review thread. Work starts after the UI PR (#17), which is now on main. Effort figures are rough estimates.

Decisions from the design call

* v1 scope: users test new models on benchmarks we own, bringing their own base URL and key.
* Deferred: testing agentic or multi-agent systems. A good-to-have, picked up after engineer-built benchmarks.
* Deferred: engineers setting up their own benchmarks. Picked up before the agentic feature. Direction so far: the user downloads a template, fills it and uploads it back. Where the challenges live (repo or storage) is still open.
* Skipped: moving /register to a separate port. Every agent has to reach it, so a second port doesn't help.
* New: an LLM gateway. Agents never receive a real API key (see Backend).

Why

The harness now has a UI, but it was built for one person on one machine. To open it to all of KeyValue we need to know who is using it, keep their data, and handle API keys safely.

What's missing today

* No login. Anyone who can reach the page can start runs, cancel runs and delete models.
* No record of who ran what.
* Models and API keys disappear when the API restarts. UI-added models live only in memory, and queued jobs on them fail.
* A security gap. Anyone who can reach the API can request a running job's model key through /register.
* Run history lives in one SQLite file and in Redis. That doesn't scale to a whole company.

What we're bringing in

1. Login

* Google sign-in, restricted to @keyvalue.systems (same approach as KeyBoard).
* Two roles: user and admin.
* Users see their own runs by default and can cancel only their own. Admins can see and cancel everything.

2. Postgres as the platform database

* Replaces the SQLite file for users, models, connections, runs and an audit log.
* Redis stays, for the job queue and active job state only.
* The Slack bot (admin-owned) moves to a read-only Postgres role.

3. Per-user model connections (bring your own key)

* KV LiteLLM (default): the user pastes their LiteLLM virtual key once. The URL is fixed by the platform. We aim to list the models the key can use, if the proxy supports it.
* Custom: for models not on LiteLLM. The user supplies an OpenAI-compatible or Anthropic-style URL and key.
* Connections are strictly per user. A job runs with the triggering user's own connection.
* Spend limits stay in LiteLLM, so the harness has no budget system.

4. Key security

* API keys are stored encrypted (AES-256-GCM) with a key held in AWS Secrets Manager.
* Keys are write-only: never shown or returned after saving.
* Agents never receive a real key. They get a revocable per-job proxy id and call an LLM gateway, which holds the key.
* Custom URLs must be HTTPS. The internal-address check is enforced at the gateway when it connects, not when the URL is saved, so DNS tricks can't bypass it.

5. Reliable models

* Jobs reference a model by id, and deleting a model that has runs archives it.
* Restarts can no longer lose models, and a delete can't strand queued jobs.

6. User-visible changes

* Login page and a user menu with sign-out.
* A "Triggered by" column on runs, and a "My runs / All runs" filter.
* A two-step Add model flow: choose a connection, then choose a model.

7. Hardening

* An audit log of model, connection, key and run activity.
* Run history served from Postgres, with expiry on finished jobs in Redis.
* Rate limiting on login and the model endpoints.

Backend in more detail

LLM gateway

* A small separate service in the same repo. It is the only path from agent containers to the LLM.
* Per-job proxy id: when a job starts, the API creates an id and stores it in Redis (runtime data) with the connection, job and an expiry. Each worker gets its own id. It is revoked when the job ends.
* The agent gets the gateway URL and the proxy id, never the user's key. /register returns only those, is served once per job, and job ids become full UUIDs instead of 8 characters.
* For each model call the gateway: looks up the id, rejects it if unknown, expired or the job isn't running, loads the connection from Postgres, decrypts the key, checks the target host, then forwards the request with the real key and streams the response back. It handles OpenAI-style and Anthropic-style requests.
* Host check: the gateway resolves the host, rejects private, link-local and metadata addresses, and connects to that exact address.
* Network layout: Postgres and Redis sit on a backend network. Agents are only on the bench network. The gateway is on both.
* Limit: this protects the LLM call path. It does not stop a hostile agent from probing other hosts on bench, which is what the network separation covers.

Data model (Postgres)

Table
	Purpose

users
	Email, name, role, last login

connections
	Per-user, litellm or custom, base URL, API type, encrypted key, key version

models
	Belongs to a connection and an owner, model id, thinking level, archived flag

run_requests
	One row per start: run id, user, model, benchmark, challenges, time

runs
	Today's run results, plus run id, model id and a model-name snapshot

audit_log
	Who did what, and when


How a run flows

1. POST /jobs arrives with a session, and the API checks the model belongs to that user.
2. It records a run_requests row, creates a per-job proxy id in Redis, then queues the job with the model id and user id.
3. The agent container calls /register and receives the gateway URL and its proxy id. It never sees the user's key.
4. Every model call goes to the gateway, which resolves the id, decrypts the key, checks the host and forwards the request.
5. The agent runs and posts its result with its one-time token, as it does today.
6. The proxy id is revoked and the final result is written to runs in Postgres, linked to the run request and so to the user.

Permissions

Action
	User
	Admin

Start a run
	Own models
	Own models

See runs
	Own, with a toggle to all
	All

Cancel a run
	Own
	Any

Manage connections and models
	Own
	None, by design


Phases

Phase
	Scope
	Rough effort

1
	Postgres foundation, network separation, Slack bot read path
	~3 days

2
	Login, users table, run ownership, UI changes
	~3 days

3
	Connections, encrypted keys, LiteLLM and custom flows
	~3 days

3b
	LLM gateway: proxy ids, streaming forward for both API styles, host check, tests
	~4-5 days (estimate)

4
	Audit log, rate limiting, Redis expiry
	~2 days


Phase 1 is the riskiest, so it goes first.

Open questions

* Does Redis hold only ids for the runtime record (gateway decrypts from Postgres, recommended), or the decrypted key for the job's lifetime?
* Do agents keep open internet access? The cyber benchmark may need it.
* Should the gateway record token usage per job? Proposed: not in v1.
* What is KV's LiteLLM base URL, and does /v1/models work with a user's key?
* Can one person hold more than one LiteLLM key (for example per team)?
* Do reports and the per-model result files stay on the shared volume, or move to Postgres?
* For engineer-built benchmarks: the template format, and where user-specific challenges are stored.

Not yet verified

* That the agent needs no code change beyond the /register response (the baseUrl and apiKey come from a generated models.json).
* Streaming through the gateway for both API styles, and LiteLLM's model list and thinkingLevel handling.
* The Auth.js Express adapter's fit with Express 5.
* The Slack bot's and the reports service's exact read paths, so the migration list may be missing callers.

