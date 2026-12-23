# Frontend Design

Built with **SvelteKit** (Svelte 5), with **ui-sdk** for components (see "Using ui-sdk" below). The frontend lives in `frontend/` and talks only to the backend REST API with the better-auth session cookie. No keys or secrets ever reach the browser beyond what the user types into the connection form.

**SvelteKit setup (my calls):**
- `adapter-static` in SPA mode (`ssr = false`, fallback `index.html`), served by nginx in the `harness` namespace. There is no Node server to run, and SvelteKit's server side would add nothing since all data comes from the backend. If a server-side route guard is wanted later, switching to `adapter-node` is a contained change.
- Same-origin deployment: the ingress routes `/api` to the backend and everything else to the frontend, so the session cookie is first-party and there is no CORS. (Depends on the hostname/TLS answer, README open question 0b.)
- Auth client: better-auth's Svelte client (`better-auth/svelte`) for sign-in, session and sign-out. A root `+layout.ts` loads the session; routes under `(app)/` redirect to `/login` without one, and `(admin)/` additionally requires `role === 'admin'`.
- Data: typed `fetch` wrappers in `src/lib/api/` called from `+page.ts` load functions, with polling (`invalidate` on an interval) for active runs.

## Using ui-sdk

ui-sdk (`@ui-sdk/core` plus `@ui-sdk/svelte`) is a headless behaviour library: components carry keyboard, focus, selection and ARIA but render no styles of their own. `@ui-sdk/core/web.css` gives an optional default look, and we style the rest from `data-slot` and state attributes (`data-open`, `data-pressed`). The project ships a `ui-sdk` skill at `.agents/skills/ui-sdk/`; the builder reads it and then the docs installed with the package (`node_modules/@ui-sdk/svelte/docs/llms.txt`, then only the component pages needed).

Rules that shape the frontend (from the skill):
- Import each component from its own entry (`@ui-sdk/svelte/select`), never from a package root or `@ui-sdk/core/internal/*`. `@layer ui-sdk;` goes at the top of the global stylesheet.
- Don't hand-roll anything ui-sdk ships. A `div` with `role="dialog"`, `"listbox"`, `"tablist"` and so on is a bug.
- Svelte specifics: `bind:value` on `$state`, share state with `setContext`/`getContext`, never module-level `$state` (shared across requests when rendered on a server), props typed with `interface Props`.
- Forms use `Field` with `FieldLabel`/`FieldError`; text goes in `Input`/`PasswordInput`/`Textarea`, not `FieldControl`.
- Every control is named (label part or `aria-label`), and keyed lists use ids, not indexes.

Screens map onto components (builder confirms against the installed docs):

| Need | Component |
|---|---|
| Sign in, run, register, cancel | Button |
| Pick a model, connection or API style | Select (Combobox when the connection's model list is long) |
| Pick challenges (with "all") | Checkbox group, or Listbox with multiple selection |
| Add model, add connection, start run | Dialog (the two-step add model flow is a Dialog with steps) |
| Cancel a run, archive a model, replace a key | Alert Dialog |
| API key and URL fields | Field + `PasswordInput` / `Input` |
| Runs and benchmarks tables | plain table markup with Pagination |
| My runs / All runs | Segmented Control (or Tabs) |
| Run trace timing | Waterfall (if the Netra trace data can feed it; otherwise a link out) |
| Feedback after actions | Toast |
| Sign-out, user menu | Menu |
| Progress of a run | Progress |

Agent-readiness (the skill's step 3, adopted from the start, since the harness is itself an agent platform): the frontend creates one `createAgent` bridge from `@ui-sdk/svelte/agent` in client code. Requirements:
- `data-agent-secret` on the API-key field, so an agent may fill it but never read it back (password fields are already secret).
- `data-agent-confirm="<what it does>"` on the confirming button of any action an agent must not do alone: cancel a run, archive a model, replace or delete a connection key, register a benchmark, change a user's role. The bridge's `allow` asks the person.
- Controls an agent should use are ui-sdk parts, not bare `<button>`/`<input>`.
- Tests include at least the agent test from the skill's `agent-ready.md`, plus the keyboard/focus/ARIA tests from `testing.md`.

## Principles

- The UI is a thin client: permissions are enforced by the backend; the UI only hides what a role cannot do.
- Keys are write-only: after saving, a connection shows a masked placeholder and "replace key", never the value.
- A run's state comes from the backend by polling (every 2-3s while a run is active, backing off when idle); server-sent events are a later improvement.
- The look follows the AI Scout identity from the old UI where the design system allows it (see the old `src/ui/` at `main` for reference), but it is rebuilt, not ported.

## Screens

```mermaid
flowchart TD
  L[Login] --> S[Shell with user menu]
  S --> B[Benchmarks]
  S --> RN[Runs]
  S --> M[Models and connections]
  S --> AD["Admin, admins only"]
  B --> BD[Benchmark detail] --> SR[Start a run]
  RN --> RD[Run detail]
  M --> AM["Add model: choose connection, then model"]
  AD --> AB[Register benchmark]
  AD --> AU[Users and roles]
  AD --> AL[Audit log]
```

### Login
Google sign-in button; shows a clear message if the account is outside `@keyvalue.systems`. No other login method.

### Shell
Top bar with a user menu (name, role, sign out); navigation: Benchmarks, Runs, Models, and (admins) Admin.

### Benchmarks
List of loaded benchmarks (name, version/commit, challenge count, status). Detail page: description, challenges with their prompts, and a **Run** action.

**Start a run** (dialog or page): choose one of your models, choose challenges (a checklist with "all"), confirm. Shows the number of runs that will be queued. Disabled with an explanation if the user has no model.

### Runs
Table of runs: benchmark/challenge, model, status, **Triggered by**, started, duration. Filter: **My runs / All runs** (users default to mine; the toggle is available to everyone for visibility, per the platform plan: users see their own by default and admins see all). Cancel is shown only on runs the user owns (admins: any). Run detail: status timeline, error text, result (e.g. flag found / score), link to the trace in Netra, and the model-name snapshot.

### Models and connections
Two-step **Add model**:
1. Choose a connection (or add one): *KV LiteLLM* (paste your virtual key once; URL fixed by the platform) or *Custom* (HTTPS URL, API style OpenAI-compatible or Anthropic, key).
2. Choose a model: picked from the connection's model list when the proxy supports it, otherwise typed; set the thinking level.

List shows each model with its connection, archived models hidden by default. Deleting a model that has runs archives it.

### Admin
- **Benchmarks:** register by URL (git URL, ref), see load status and errors, refresh to a new commit.
- **Users:** list, change role.
- **Audit log:** filterable read-only view.
Admins cannot manage other users' connections or models (by design).

## Structure

```
frontend/
  package.json  svelte.config.js  vite.config.ts  Dockerfile (nginx)
  src/
    app.html
    lib/
      api/          typed client for specs/api.md (one module per router)
      auth/         better-auth svelte client, session helpers
      components/   shared pieces built on ui-sdk
      polling.ts    interval-based invalidation for active runs
    routes/
      login/
      (app)/        guarded: benchmarks/, runs/, models/
      (admin)/      guarded + admin only: benchmarks/, users/, audit/
      +layout.ts    loads the session
```

## Error and empty states

Every list has an empty state that says what to do next (no benchmarks yet; no models yet, add one). Backend `{error: {code, message}}` bodies are shown as inline messages. A 401 sends the user to login; a 403 shows a plain "not allowed".

## Left to the builder

Component choices from ui-sdk; table and filter behaviour; polling cadence; a11y; the nginx config.
