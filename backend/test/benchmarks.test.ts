import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { LOAD_QUEUE } from "../src/contracts/queue.ts";
import { createRegistry } from "../src/infra/registry.ts";
import { startLoadProcessor } from "../src/queue/loadProcessor.ts";
import { createSampleRepo, createTestApp } from "./support/app.ts";

let app: Awaited<ReturnType<typeof createTestApp>>;
let repo: ReturnType<typeof createSampleRepo>;
let admin: Awaited<ReturnType<typeof app.signIn>>;
let user: typeof admin;

beforeAll(async () => {
	app = await createTestApp(1);
	const jobs = new Queue(LOAD_QUEUE, { connection: { url: app.config.REDIS_URL } });
	await jobs.obliterate({ force: true });
	await jobs.close();
	repo = createSampleRepo();
	admin = await app.signIn("admin");
	user = await app.signIn("user");
});
afterAll(async () => {
	repo.remove();
	await app.close();
});

const register = (ref = "main") => admin.agent.post("/api/benchmarks").send({ gitUrl: repo.url, ref });
const status = async (id: string) => (await admin.agent.get(`/api/benchmarks/${id}/status`).expect(200)).body;

describe("benchmarks", () => {
	it("only lets admins register or read load status", async () => {
		await user.agent.post("/api/benchmarks").send({ gitUrl: repo.url, ref: "main" }).expect(403);
		await user.agent.get(`/api/benchmarks/${user.userId}/status`).expect(403);
	});

	it.each([
		["a credential in the URL", { gitUrl: "https://u:p@example.com/r.git", ref: "main" }],
		["a non-https URL", { gitUrl: "ssh://example.com/r.git", ref: "main" }],
		["an option as ref", { gitUrl: "https://example.com/r.git", ref: "--upload-pack=x" }],
	])("rejects %s", async (_name, body) => {
		await admin.agent.post("/api/benchmarks").send(body).expect(400);
	});

	it("loads a repository through the queue and reloading the commit is idempotent", async () => {
		const worker = startLoadProcessor(app.config, app.services);
		const created = await register().expect(202);
		expect(created.body).toMatchObject({ status: "loading", commitSha: repo.sha });
		await expect.poll(async () => (await status(created.body.id)).status, { timeout: 15_000 }).toBe("ready");
		await worker.close();

		const again = await register(repo.sha).expect(200);
		expect(again.body.id).toBe(created.body.id);
		await app.services.benchmark.load(created.body.id);

		const list = await user.agent.get("/api/benchmarks").expect(200);
		expect(list.body.items).toMatchObject([{ challengeCount: 2 }]);
		const detail = await user.agent.get(`/api/benchmarks/${created.body.id}`).expect(200);
		expect(detail.body.challenges.map((item: { key: string }) => item.key)).toEqual(["arithmetic", "secret-file"]);
		expect(Object.keys(detail.body.challenges[0]).sort()).toEqual(["id", "key", "prompt", "tags", "title"]);

		const answers = await app.db.selectFrom("challenges").select("answer").execute();
		expect(answers).toHaveLength(2);
		const bodies = JSON.stringify([created.body, again.body, list.body, detail.body, await status(created.body.id)]);
		for (const { answer } of answers) expect(bodies).not.toContain(answer);
	});

	it("keeps a failed load with its reason and reloads the same row", async () => {
		writeFileSync(join(repo.dir, "benchmark.yaml"), "apiVersion: nope\n");
		repo.commit();
		const created = await register().expect(202);
		await app.services.benchmark.load(created.body.id);
		expect(await status(created.body.id)).toMatchObject({ status: "failed", error: expect.stringContaining("apiVersion") });
		await user.agent.get(`/api/benchmarks/${created.body.id}`).expect(404);
		await user.agent.get("/api/admin/benchmarks").expect(403);
		const every = await admin.agent.get("/api/admin/benchmarks").expect(200);
		expect(every.body.items[0]).toMatchObject({ id: created.body.id, status: "failed", gitUrl: repo.url, error: expect.stringContaining("apiVersion") });

		const retried = await register().expect(202);
		expect(retried.body.id).toBe(created.body.id);
		expect(await status(created.body.id)).toMatchObject({ status: "loading", error: null });
		const list = await user.agent.get("/api/benchmarks").expect(200);
		expect(list.body.items[0].commitSha).toBe(repo.sha);
	});

	it("refreshes to a new commit from the same URL", async () => {
		const sha = repo.commit();
		const first = (await user.agent.get("/api/benchmarks").expect(200)).body.items[0];
		await user.agent.post(`/api/benchmarks/${first.id}/refresh`).expect(403);
		const fresh = await admin.agent.post(`/api/benchmarks/${first.id}/refresh`).expect(202);
		expect(fresh.body.commitSha).toBe(sha);
		expect(fresh.body.id).not.toBe(first.id);
		await admin.agent.post(`/api/benchmarks/${first.id}/refresh`).send({ ref: "nope" }).expect(400);
	});

	it("rejects a ref that does not exist", async () => {
		await register("nope").expect(400);
	});
});

describe("GHCR lookup", () => {
	const config = loadConfig({
		DATABASE_URL: "postgres://u:p@localhost:5432/db",
		REDIS_URL: "redis://localhost:6379",
		BETTER_AUTH_SECRET: "x".repeat(32),
		BETTER_AUTH_URL: "http://localhost:3000",
		GATEWAY_URL: "http://gateway:3000",
	});

	it("returns the manifest digest and fails when the tag is absent", async () => {
		const answer = (manifest: Response) => async (url: string | URL | Request) =>
			String(url).includes("/token") ? Response.json({ token: "t" }) : manifest.clone();
		const found = createRegistry(config, answer(new Response(null, { headers: { "docker-content-digest": "sha256:1" } })));
		await expect(found.digest("ghcr.io/a/b", "c")).resolves.toBe("sha256:1");
		const absent = createRegistry(config, answer(new Response(null, { status: 404 })));
		await expect(absent.digest("ghcr.io/a/b", "c")).rejects.toThrow("image not found: ghcr.io/a/b:c");
	});
});
