import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestApp } from "./support/app.ts";
import { seedRun } from "./support/seedRun.ts";

let app: Awaited<ReturnType<typeof createTestApp>>;
let user: Awaited<ReturnType<typeof app.signIn>>;

beforeAll(async () => {
	app = await createTestApp(4);
	user = await app.signIn("user");
});
afterAll(() => app.close());

it("averages finished runs per model and benchmark", async () => {
	const { runId } = await seedRun(app.db);
	const run = await app.db.selectFrom("runs").selectAll().where("id", "=", runId).executeTakeFirstOrThrow();
	await app.db.updateTable("runs").set({ status: "done", result: { success: true }, cost_usd: 0.2, duration_ms: 100 }).where("id", "=", runId).execute();
	const { id: _id, queued_at: _queuedAt, ...copy } = run;
	await app.db
		.insertInto("runs")
		.values([
			// Errored before any cost was known: counts against the pass rate, not the averages.
			{ ...copy, status: "error" },
			{ ...copy, status: "cancelled" },
		])
		.execute();

	const url = `/api/compare?benchmarkId=${run.benchmark_id}`;
	const { body } = await user.agent.get(url).expect(200);
	const expected = { runCount: 2, passRate: 0.5, avgCostUsd: 0.2, avgDurationMs: 100 };
	expect(body.items).toHaveLength(1);
	expect(body.items[0]).toMatchObject({ ...expected, model: { id: run.model_id }, challenges: [{ key: "c1", ...expected }] });
	expect(JSON.stringify(body)).not.toContain("Hello from the fake LiteLLM.");

	const both = await user.agent.get(`${url}&benchmarkId=${run.id}&modelId=${run.model_id}`).expect(200);
	expect(both.body.items).toHaveLength(1);
	expect((await user.agent.get(`${url}&modelId=${run.id}`).expect(200)).body.items).toEqual([]);
	await user.agent.get("/api/compare").expect(400);
});
