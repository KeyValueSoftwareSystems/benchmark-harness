const id = { type: "string", format: "uuid" };
const text = { type: "string" };
const number = { type: "number", minimum: 0 };
const integer = { type: "integer", minimum: 1 };
const apiType = { type: "string", enum: ["openai-completions", "openai-responses", "anthropic-messages"] };
const status = { type: "string", enum: ["queued", "starting", "running", "done", "error", "cancelled", "timeout"] };

const object = (properties: object, required: string[]) => ({ type: "object", additionalProperties: false, properties, required });
const path = (name = "id") => ({ name, in: "path", required: true, schema: id });
const query = (name: string, schema: object) => ({ name, in: "query", schema });
const body = (schema: object, example: object) => ({ required: true, content: { "application/json": { schema, example } } });
const op = (tag: string, summary: string, extra: object = {}) => ({ tags: [tag], summary, responses: { default: { description: "JSON" } }, ...extra });

export const openapi = {
	openapi: "3.1.0",
	info: { title: "Benchmark harness API", version: "0.1.0" },
	security: [{ session: [] }],
	components: { securitySchemes: { session: { type: "apiKey", in: "cookie", name: "better-auth.session_token" } } },
	paths: {
		"/healthz": { get: op("health", "Process is up", { security: [] }) },
		"/readyz": { get: op("health", "Postgres and Redis are reachable", { security: [] }) },
		"/api/me": { get: op("users", "The signed-in user") },
		"/api/admin/users": { get: op("admin", "List users (admin)") },
		"/api/admin/users/{id}/role": {
			put: op("admin", "Change a role (admin)", {
				parameters: [path()],
				requestBody: body(object({ role: { type: "string", enum: ["user", "admin"] } }, ["role"]), { role: "admin" }),
			}),
		},
		"/api/admin/audit": {
			get: op("admin", "Audit log, newest first (admin)", {
				parameters: [
					query("actor", id),
					query("action", text),
					query("from", { type: "string", format: "date-time" }),
					query("to", { type: "string", format: "date-time" }),
					query("cursor", id),
					query("limit", { type: "integer", minimum: 1, maximum: 200, default: 50 }),
				],
			}),
		},
		"/api/admin/benchmarks": { get: op("admin", "Every benchmark version with its load state (admin)") },
		"/api/models": {
			get: op("models", "List models", { parameters: [query("archived", { type: "string", enum: ["1"] })] }),
			post: op("models", "Add a model (admin)", {
				requestBody: body(
					object(
						{
							modelName: text,
							displayName: text,
							apiType,
							thinkingLevel: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
							pricing: object({ input: number, output: number, cacheRead: number, cacheWrite: number }, ["input", "output", "cacheRead", "cacheWrite"]),
							contextWindow: integer,
							maxOutputTokens: integer,
						},
						["modelName", "apiType", "pricing", "contextWindow", "maxOutputTokens"],
					),
					{
						modelName: "gemini/gemini-2.5-flash",
						apiType: "openai-completions",
						pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxOutputTokens: 4096,
					},
				),
			}),
		},
		"/api/models/{id}": { delete: op("models", "Delete, or archive if used (admin)", { parameters: [path()] }) },
		"/api/benchmarks": {
			get: op("benchmarks", "List benchmarks"),
			post: op("benchmarks", "Register a git repository (admin)", {
				requestBody: body(object({ gitUrl: text, ref: text }, ["gitUrl", "ref"]), { gitUrl: "https://github.com/org/benchmark", ref: "main" }),
			}),
		},
		"/api/benchmarks/{id}": { get: op("benchmarks", "A ready benchmark and its challenges", { parameters: [path()] }) },
		"/api/benchmarks/{id}/refresh": {
			post: op("benchmarks", "Register a new version from the same URL (admin)", {
				parameters: [path()],
				requestBody: body(object({ ref: text }, []), { ref: "main" }),
			}),
		},
		"/api/benchmarks/{id}/status": { get: op("benchmarks", "Load status and error (admin)", { parameters: [path()] }) },
		"/api/runs": {
			get: op("runs", "List runs", {
				parameters: [
					query("scope", { type: "string", enum: ["mine", "all"], default: "mine" }),
					query("benchmarkId", id),
					query("modelId", id),
					query("status", status),
					query("cursor", id),
					query("limit", { type: "integer", minimum: 1, maximum: 200, default: 50 }),
				],
			}),
			post: op("runs", "Start one run per challenge", {
				requestBody: body(
					object({ modelId: id, benchmarkId: id, challengeKeys: { type: "array", items: text }, requestId: { type: "string", minLength: 8 } }, [
						"modelId",
						"benchmarkId",
						"challengeKeys",
						"requestId",
					]),
					{ modelId: "<model id>", benchmarkId: "<benchmark id>", challengeKeys: ["arithmetic"], requestId: "my-first-run" },
				),
			}),
		},
		"/api/compare": {
			get: op("runs", "Pass rate, cost and time per model and benchmark", {
				parameters: [{ ...query("benchmarkId", { type: "array", items: id }), required: true }, query("modelId", id)],
			}),
		},
		"/api/runs/{id}": { get: op("runs", "One run; details for its owner and admins", { parameters: [path()] }) },
		"/api/runs/{id}/cancel": { post: op("runs", "Cancel a run", { parameters: [path()] }) },
		"/api/run-requests/{id}/cancel": { post: op("runs", "Cancel every run of one request", { parameters: [path()] }) },
	},
};
