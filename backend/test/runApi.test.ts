import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runQueueName } from "../src/contracts/queue.ts";
import { settingsSnapshotSchema } from "../src/contracts/settings.ts";
import { createSampleRepo, createTestApp } from "./support/app.ts";

let app: Awaited<ReturnType<typeof createTestApp>>;
let repo: ReturnType<typeof createSampleRepo>;
let jobs: Queue;
type Person = Awaited<ReturnType<typeof app.signIn>>;
let admin: Person;
let owner: Person;
let other: Person;
let benchmarkId: string;
let modelId: string;

const model = (modelName: string) => ({
	modelName,
	apiType: "openai-completions",
	pricing: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxOutputTokens: 4096,
});

beforeAll(async () => {
	app = await createTestApp(2);
	jobs = new Queue(runQueueName("sample"), { connection: { url: app.config.REDIS_URL } });
	await jobs.obliterate({ force: true });
	repo = createSampleRepo();
	admin = await app.signIn("admin");
	owner = await app.signIn("user", "owner");
	other = await app.signIn("user", "other");
	const benchmark = await admin.agent.post("/api/benchmarks").send({ gitUrl: repo.url, ref: "main" }).expect(202);
	benchmarkId = benchmark.body.id;
	await app.services.benchmark.load(benchmarkId);
	modelId = (await admin.agent.post("/api/models").send(model("test-model")).expect(201)).body.id;
});
afterAll(async () => {
	await jobs.obliterate({ force: true });
	await jobs.close();
	repo.remove();
	await app.close();
});

const body = (extra: object = {}) => ({
	modelId,
	benchmarkId,
	challengeKeys: ["secret-file", "arithmetic"],
	requestId: randomUUID(),
	...extra,
});
const start = async (person: Person = owner) =>
	(await person.agent.post("/api/runs").send(body()).expect(201)).body as { id: string; runIds: string[] };
const count = async () => (await app.db.selectFrom("runs").select("id").execute()).length;
const row = (id: string) => app.db.selectFrom("runs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

describe("starting runs", () => {
	it("creates one queued run and job per challenge", async () => {
		const { runIds } = await start();
		expect(runIds).toHaveLength(2);
		const run = await row(runIds[0]!);
		expect(run).toMatchObject({ status: "queued", model_name_snapshot: "test-model", user_id: owner.userId });
		expect(settingsSnapshotSchema.parse(run.settings_snapshot).pricing.output).toBe(2);
		for (const id of runIds) expect((await jobs.getJob(id))?.data).toEqual({ runId: id });
	});

	it("returns the same batch for a repeated requestId, even concurrently", async () => {
		const request = body();
		const before = await count();
		const send = () => owner.agent.post("/api/runs").send(request).expect(201);
		const answers = await Promise.all([send(), send(), send()]);
		answers.push(await send());
		expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1);
		expect(await count()).toBe(before + 2);
		await other.agent.post("/api/runs").send(request).expect(409);
	});

	it.each([
		["an unknown challenge", () => body({ challengeKeys: ["nope"] }), 400],
		["a duplicate challenge", () => body({ challengeKeys: ["arithmetic", "arithmetic"] }), 400],
		["an unknown benchmark", () => body({ benchmarkId: randomUUID() }), 404],
		["an unknown model", () => body({ modelId: randomUUID() }), 404],
	])("rejects %s without creating anything", async (_name, request, status) => {
		const before = await count();
		await owner.agent.post("/api/runs").send(request()).expect(status);
		expect(await count()).toBe(before);
	});

	it("rejects an archived model", async () => {
		const id = (await admin.agent.post("/api/models").send(model("old-model")).expect(201)).body.id;
		await app.db.updateTable("models").set({ archived: true }).where("id", "=", id).execute();
		await owner.agent.post("/api/runs").send(body({ modelId: id })).expect(400);
	});
});

describe("reading runs", () => {
	it("shows everyone summaries and only the owner or an admin the details", async () => {
		const { runIds } = await start();
		const id = runIds[0]!;
		await app.db
			.updateTable("runs")
			.set({ status: "done", error: "boom", trace_url: "http://trace", result: JSON.stringify({ success: true, flag: "391" }), cost_usd: "0.5" })
			.where("id", "=", id)
			.execute();

		const summary = (await other.agent.get(`/api/runs/${id}`).expect(200)).body;
		expect(summary).toMatchObject({ status: "done", success: true, challenge: { key: "arithmetic" } });
		const listed = (await other.agent.get("/api/runs?scope=all").expect(200)).body;
		for (const text of [JSON.stringify(summary), JSON.stringify(listed)]) {
			for (const hidden of ['"391"', "FLAG{", "boom", "http://trace"]) expect(text).not.toContain(hidden);
		}

		for (const person of [owner, admin]) {
			const full = (await person.agent.get(`/api/runs/${id}`).expect(200)).body;
			expect(full).toMatchObject({ error: "boom", traceUrl: "http://trace", costUsd: 0.5, result: { flag: "391" } });
		}
		await owner.agent.get(`/api/runs/${randomUUID()}`).expect(404);
	});

	it("filters and pages through runs that share a queue time", async () => {
		expect((await other.agent.get("/api/runs").expect(200)).body.items).toEqual([]);
		const total = await count();
		const seen: string[] = [];
		let cursor = "";
		do {
			const page = (await owner.agent.get(`/api/runs?limit=3${cursor}`).expect(200)).body;
			seen.push(...page.items.map((item: { id: string }) => item.id));
			cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : "";
		} while (cursor);
		expect(seen).toHaveLength(total);
		expect(new Set(seen).size).toBe(total);

		const done = (await owner.agent.get(`/api/runs?status=done&benchmarkId=${benchmarkId}&modelId=${modelId}`).expect(200)).body;
		expect(done.items).toHaveLength(1);
		await owner.agent.get("/api/runs?limit=201").expect(400);
	});
});

describe("cancelling runs", () => {
	it("lets only the owner or an admin cancel", async () => {
		const { id, runIds } = await start();
		const [first, second] = runIds as [string, string];
		await other.agent.post(`/api/runs/${first}/cancel`).expect(403);
		await other.agent.post(`/api/run-requests/${id}/cancel`).expect(403);
		expect((await row(first)).cancel_requested).toBe(false);

		const cancelled = await owner.agent.post(`/api/runs/${first}/cancel`).expect(200);
		expect(cancelled.body.status).toBe("cancelled");
		expect(await jobs.getJob(first)).toBeUndefined();
		await owner.agent.post(`/api/runs/${first}/cancel`).expect(409);
		await admin.agent.post(`/api/runs/${second}/cancel`).expect(200);
	});

	it("flags a running run for the worker and cancels the rest of a request", async () => {
		const { id, runIds } = await start();
		const [first, second] = runIds as [string, string];
		await app.db.updateTable("runs").set({ status: "running" }).where("id", "=", first).execute();

		const answer = await owner.agent.post(`/api/run-requests/${id}/cancel`).expect(200);
		expect(answer.body.runIds.sort()).toEqual([...runIds].sort());
		expect(await row(first)).toMatchObject({ status: "running", cancel_requested: true });
		expect(await row(second)).toMatchObject({ status: "cancelled" });

		await app.db.updateTable("runs").set({ status: "done" }).where("id", "=", first).execute();
		expect((await owner.agent.post(`/api/run-requests/${id}/cancel`).expect(200)).body.runIds).toEqual([]);
	});
});
