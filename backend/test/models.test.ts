import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createContainer } from "../src/container.ts";
import type { Role } from "../src/contracts/session.ts";
import { createTestDb } from "./support/db.ts";
import { redisUrl } from "./support/env.ts";
import { sessionAs } from "./support/session.ts";

let test: Awaited<ReturnType<typeof createTestDb>>;
let container: ReturnType<typeof createContainer>;
let userId: string;

beforeAll(async () => {
	test = await createTestDb();
	container = createContainer(
		loadConfig({
			DATABASE_URL: test.url,
			REDIS_URL: redisUrl,
			BETTER_AUTH_SECRET: "x".repeat(32),
			BETTER_AUTH_URL: "http://localhost:3000",
			GATEWAY_URL: "http://gateway:3000",
		}),
	);
	const user = await test.db
		.insertInto("user")
		.values({ name: "a", email: "a@keyvalue.systems", emailVerified: true })
		.returning("id")
		.executeTakeFirstOrThrow();
	userId = user.id;
});
afterAll(async () => {
	await container.close();
	await test.drop();
});
beforeEach(async () => {
	for (const table of ["runs", "run_requests", "challenges", "benchmarks", "models", "audit_log"] as const) {
		await test.db.deleteFrom(table).execute();
	}
});

const as = (role: Role) => request(createApp({ ...container.app, resolveSession: sessionAs({ userId, role }) }));
const body = {
	modelName: "openai/gpt-test",
	apiType: "openai-completions",
	pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxOutputTokens: 4096,
};
const audited = async () => (await test.db.selectFrom("audit_log").selectAll().orderBy("at").execute()).map((row) => row.action);
const create = async () => (await as("admin").post("/api/models").send(body).expect(201)).body.id as string;

async function useInRun(modelId: string) {
	const benchmark = await test.db
		.insertInto("benchmarks")
		.values({ git_url: "g", ref: "main", registered_by: userId, status: "loading" })
		.returning("id")
		.executeTakeFirstOrThrow();
	const challenge = await test.db
		.insertInto("challenges")
		.values({ benchmark_id: benchmark.id, key: "one", title: "t", prompt: "p" })
		.returning("id")
		.executeTakeFirstOrThrow();
	const run = { user_id: userId, model_id: modelId, benchmark_id: benchmark.id };
	const started = await test.db
		.insertInto("run_requests")
		.values({ ...run, challenge_keys: ["one"], request_id: randomUUID() })
		.returning("id")
		.executeTakeFirstOrThrow();
	await test.db
		.insertInto("runs")
		.values({ ...run, request_id: started.id, challenge_id: challenge.id, model_name_snapshot: body.modelName, settings_snapshot: {} })
		.execute();
}

describe("models", () => {
	it("lets admins add a model that everyone can list", async () => {
		const created = await as("admin").post("/api/models").send(body).expect(201);
		const listed = await as("user").get("/api/models").expect(200);
		expect(listed.body).toEqual({ items: [created.body], nextCursor: null });
		expect(created.body).toMatchObject({ ...body, displayName: null, thinkingLevel: null, archived: false });
		expect(await audited()).toEqual(["model.create"]);
	});

	it("lets only admins change the catalog", async () => {
		const id = await create();
		await as("user").post("/api/models").send({ ...body, modelName: "other" }).expect(403);
		await as("user").delete(`/api/models/${id}`).expect(403);
		expect((await as("user").get("/api/models").expect(200)).body.items).toHaveLength(1);
		expect(await audited()).toEqual(["model.create"]);
	});

	it.each([
		["a bad apiType", { apiType: "openai" }],
		["no pricing", { pricing: undefined }],
		["a partial price", { pricing: { input: 1, output: 2, cacheRead: 0 } }],
		["a negative price", { pricing: { ...body.pricing, input: -1 } }],
		["a blank name", { modelName: "  " }],
		["a fractional context window", { contextWindow: 1.5 }],
		["an unknown field", { apiKey: "k" }],
	])("rejects %s", async (_name, change) => {
		const response = await as("admin").post("/api/models").send({ ...body, ...change }).expect(400);
		expect(response.body.error.code).toBe("invalid");
		expect(await audited()).toEqual([]);
	});

	it("rejects a duplicate name", async () => {
		await create();
		await as("admin").post("/api/models").send(body).expect(409);
		expect(await audited()).toEqual(["model.create"]);
	});

	it("deletes an unused model", async () => {
		const id = await create();
		await as("admin").delete(`/api/models/${id}`).expect(204);
		expect((await as("user").get("/api/models?archived=1").expect(200)).body.items).toEqual([]);
		await as("admin").delete(`/api/models/${id}`).expect(404);
		await as("admin").delete("/api/models/nonsense").expect(400);
		expect(await audited()).toEqual(["model.create", "model.delete"]);
	});

	it("archives a model with runs, once", async () => {
		const id = await create();
		await useInRun(id);
		await as("admin").delete(`/api/models/${id}`).expect(204);
		await as("admin").delete(`/api/models/${id}`).expect(204);
		expect((await as("user").get("/api/models").expect(200)).body.items).toEqual([]);
		expect((await as("user").get("/api/models?archived=1").expect(200)).body.items).toMatchObject([{ id, archived: true }]);
		expect(await audited()).toEqual(["model.create", "model.archive"]);
	});
});
