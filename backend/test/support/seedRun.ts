import { randomUUID } from "node:crypto";
import type { SettingsSnapshot } from "../../src/contracts/settings.ts";
import type { Db } from "../../src/db/kysely.ts";

interface Seed {
	benchmark?: string;
	answer?: string | null;
	timeoutSeconds?: number;
	kind?: "flag" | "score" | "custom";
	apiType?: SettingsSnapshot["apiType"];
}

/** Seeds one queued run with everything it points at (stands in for the run APIs). */
export async function seedRun(db: Db, seed: Seed = {}) {
	const { benchmark = `test-${randomUUID()}`, answer = "Hello from the fake LiteLLM.", kind = "flag" } = seed;
	const apiType = seed.apiType ?? "openai-completions";
	const pricing = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
	const settings: SettingsSnapshot = {
		modelName: `model-${randomUUID()}`,
		apiType,
		thinkingLevel: null,
		pricing,
		contextWindow: 1000,
		maxOutputTokens: 100,
	};
	const id = (row: { id: string }) => row.id;
	const userId = await db
		.insertInto("user")
		.values({ name: "u", email: `${randomUUID()}@example.com`, emailVerified: true, image: null, last_login_at: null })
		.returning("id")
		.executeTakeFirstOrThrow()
		.then(id);
	const benchmarkId = await db
		.insertInto("benchmarks")
		.values({
			name: benchmark,
			git_url: "https://example.com/b.git",
			ref: "main",
			commit_sha: randomUUID(),
			image: "ghcr.io/x/y",
			image_digest: "sha256:0",
			spec: { concurrency: 2, timeoutSeconds: seed.timeoutSeconds ?? 30, result: { kind } },
			status: "ready",
			registered_by: userId,
		})
		.returning("id")
		.executeTakeFirstOrThrow()
		.then(id);
	const challengeId = await db
		.insertInto("challenges")
		.values({ benchmark_id: benchmarkId, key: "c1", title: "C1", prompt: "say hello", answer })
		.returning("id")
		.executeTakeFirstOrThrow()
		.then(id);
	const modelId = await db
		.insertInto("models")
		.values({
			model_name: settings.modelName,
			api_type: apiType,
			pricing,
			context_window: 1000,
			max_output_tokens: 100,
		})
		.returning("id")
		.executeTakeFirstOrThrow()
		.then(id);
	const requestId = await db
		.insertInto("run_requests")
		.values({ user_id: userId, model_id: modelId, benchmark_id: benchmarkId, challenge_keys: ["c1"], request_id: randomUUID() })
		.returning("id")
		.executeTakeFirstOrThrow()
		.then(id);
	const runId = await db
		.insertInto("runs")
		.values({
			request_id: requestId,
			user_id: userId,
			model_id: modelId,
			model_name_snapshot: settings.modelName,
			settings_snapshot: settings,
			benchmark_id: benchmarkId,
			challenge_id: challengeId,
		})
		.returning("id")
		.executeTakeFirstOrThrow()
		.then(id);
	return { runId, benchmark, modelName: settings.modelName };
}
