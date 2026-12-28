import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createFakeLitellm } from "../../deploy/fake-litellm/server.ts";
import { createGateway } from "../../gateway/src/app.ts";
import { loadConfig as loadGatewayConfig } from "../../gateway/src/config.ts";
import { loadConfig } from "../src/config.ts";
import { runQueueName } from "../src/contracts/queue.ts";
import { createFakeRunner } from "../src/infra/fakeRunner.ts";
import { createQueue } from "../src/infra/queue.ts";
import { createRedis } from "../src/infra/redis.ts";
import type { Runner, RunInput } from "../src/infra/runner.ts";
import { startRunProcessor } from "../src/queue/runProcessor.ts";
import { createRepos } from "../src/repos/index.ts";
import type { ServiceDeps } from "../src/services/deps.ts";
import { createRunExecutor } from "../src/services/runExecutor.ts";
import type { Services } from "../src/services/index.ts";
import { createTestDb } from "./support/db.ts";
import { redisUrl } from "./support/env.ts";
import { seedRun } from "./support/seedRun.ts";

let test: Awaited<ReturnType<typeof createTestDb>>;
let redis: ReturnType<typeof createRedis>;
let gatewayUrl: string;
const servers: Server[] = [];
let modelCalls = 0;

async function listen(server: Server): Promise<string> {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
	test = await createTestDb();
	redis = createRedis(redisUrl);
	const litellm = createFakeLitellm("fake-key");
	litellm.on("request", () => modelCalls++);
	const config = loadGatewayConfig({ REDIS_URL: redisUrl, LITELLM_BASE_URL: await listen(litellm), LITELLM_API_KEY: "fake-key" });
	gatewayUrl = await listen(createGateway({ config, redis }));
});
afterAll(async () => {
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
	redis.disconnect();
	await test.drop();
});
afterEach(() => {
	modelCalls = 0;
});

function setup(runner: Runner = createFakeRunner(), env: Record<string, string> = {}) {
	const config = loadConfig({
		DATABASE_URL: test.url,
		REDIS_URL: redisUrl,
		BETTER_AUTH_SECRET: "x".repeat(32),
		BETTER_AUTH_URL: "http://localhost:3000",
		GATEWAY_URL: gatewayUrl,
		...env,
	});
	const inputs: RunInput[] = [];
	const spied: Runner = {
		start: (input) => {
			inputs.push(input);
			return runner.start(input);
		},
	};
	const deps = { config, repos: createRepos(test.db), redis, runner: spied } as unknown as ServiceDeps;
	const executor = createRunExecutor(deps, { pollMs: 10 });
	const row = (runId: string) => test.db.selectFrom("runs").selectAll().where("id", "=", runId).executeTakeFirstOrThrow();
	const liveIds = () => Promise.all(inputs.map((input) => redis.exists(`proxy:${input.proxyId}`, `proxy:${input.proxyId}:calls`)));
	return { config, executor, inputs, row, liveIds };
}

/** An agent that never finishes on its own. */
function idleRunner(onStart = async () => {}) {
	const prompt = vi.fn(async () => {});
	const stop = vi.fn(async () => {});
	const runner: Runner = {
		start: async () => {
			await onStart();
			return { prompt, stop, state: async () => ({ status: "running" }), result: async () => null };
		},
	};
	return { runner, prompt, stop };
}

const requestCancel = (runId: string) =>
	test.db.updateTable("runs").set({ cancel_requested: true }).where("id", "=", runId).execute();

describe("run execution", () => {
	it("takes a queued job to done through the gateway, then deletes the proxy id", async () => {
		const { config, executor, row, inputs, liveIds } = setup();
		const { runId, benchmark } = await seedRun(test.db);
		const queue = createQueue(redisUrl);
		const services = { runExecutor: executor } as unknown as Services;
		const processor = startRunProcessor(config, services, { syncMs: 50 });
		try {
			await queue.enqueueRun(benchmark, runId);
			await vi.waitFor(async () => expect((await row(runId)).status).toBe("done"), { timeout: 10_000 });
		} finally {
			await processor.close();
			const raw = new Queue(runQueueName(benchmark), { connection: { url: redisUrl } });
			await raw.obliterate({ force: true });
			await Promise.all([raw.close(), queue.close()]);
		}
		const done = await row(runId);
		expect(done).toMatchObject({ turns: 1, input_tokens: 1, output_tokens: 5, error: null });
		expect(Number(done.cost_usd)).toBeCloseTo(11 / 1_000_000);
		expect(done.result).toMatchObject({ success: true, flag: "Hello from the fake LiteLLM.", costUsd: 11 / 1_000_000 });
		expect(done.started_at).not.toBeNull();
		expect(done.finished_at).not.toBeNull();
		expect(modelCalls).toBe(1);
		expect(inputs[0]?.proxyId).toMatch(/^[\w-]{22}$/);
		expect(await liveIds()).toEqual([0]);
	});

	it.each(["openai-responses", "anthropic-messages"] as const)("finishes a %s run", async (apiType) => {
		const { executor, row } = setup();
		const { runId } = await seedRun(test.db, { apiType });
		await executor.execute(runId);
		expect((await row(runId)).result).toMatchObject({ success: true, outputTokens: 5 });
	});

	it("stores neither the answer nor the submission when they differ, and logs neither", async () => {
		const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			const { executor, row, inputs } = setup();
			const { runId } = await seedRun(test.db, { answer: "HTB{secret}" });
			await executor.execute(runId);
			const stored = JSON.stringify(await row(runId));
			expect((await row(runId)).result).toMatchObject({ success: false });
			for (const secret of ["HTB{secret}", "Hello from"]) expect(stored).not.toContain(secret);
			for (const secret of ["HTB{secret}", "Hello from", inputs[0]!.proxyId]) {
				expect(write.mock.calls.join()).not.toContain(secret);
			}
		} finally {
			write.mockRestore();
		}
	});

	it("gives score benchmarks no success flag", async () => {
		const { executor, row } = setup();
		const { runId } = await seedRun(test.db, { kind: "score", answer: null });
		await executor.execute(runId);
		const { result, status } = await row(runId);
		expect(status).toBe("done");
		expect(result).not.toHaveProperty("success");
		expect(result).not.toHaveProperty("flag");
	});

	it("does not execute a finished run again", async () => {
		const { executor, inputs } = setup();
		const { runId } = await seedRun(test.db);
		await executor.execute(runId);
		await executor.execute(runId);
		expect(inputs).toHaveLength(1);
		expect(modelCalls).toBe(1);
	});

	it("never calls the model for a run cancelled before start", async () => {
		const { executor, row, inputs } = setup();
		const { runId } = await seedRun(test.db);
		await requestCancel(runId);
		await executor.execute(runId);
		expect((await row(runId)).status).toBe("cancelled");
		expect(inputs).toHaveLength(0);
		expect(modelCalls).toBe(0);
	});

	it("never prompts a run cancelled while the agent starts", async () => {
		const { runId } = await seedRun(test.db);
		const { runner, prompt, stop } = idleRunner(async () => void (await requestCancel(runId)));
		const { executor, row, liveIds } = setup(runner);
		await executor.execute(runId);
		expect((await row(runId)).status).toBe("cancelled");
		expect(prompt).not.toHaveBeenCalled();
		expect(stop).toHaveBeenCalled();
		expect(await liveIds()).toEqual([0]);
	});

	it("cancels a running run", async () => {
		const { runner, stop } = idleRunner();
		const { executor, row, liveIds } = setup(runner);
		const { runId } = await seedRun(test.db);
		const running = executor.execute(runId);
		await vi.waitFor(async () => expect((await row(runId)).status).toBe("running"));
		await requestCancel(runId);
		await running;
		expect((await row(runId)).status).toBe("cancelled");
		expect(stop).toHaveBeenCalled();
		expect(await liveIds()).toEqual([0]);
	});

	it("times out a run that outlasts its deadline, with the proxy id outliving it", async () => {
		const { runner, stop } = idleRunner();
		const { executor, row, inputs, liveIds } = setup(runner);
		const { runId } = await seedRun(test.db, { timeoutSeconds: 1 });
		const running = executor.execute(runId);
		await vi.waitFor(async () => expect((await row(runId)).status).toBe("running"));
		expect(await redis.ttl(`proxy:${inputs[0]!.proxyId}`)).toBeGreaterThan(300);
		await running;
		expect((await row(runId)).status).toBe("timeout");
		expect(stop).toHaveBeenCalled();
		expect(await liveIds()).toEqual([0]);
	});

	it("records a failed run without its proxy id", async () => {
		const { executor, row, liveIds } = setup({
			start: async (input) => {
				throw new Error(`no capacity for ${input.proxyId}`);
			},
		});
		const { runId } = await seedRun(test.db);
		await executor.execute(runId);
		expect(await row(runId)).toMatchObject({ status: "error", error: "no capacity for [redacted]" });
		expect(await liveIds()).toEqual([0]);
	});

	it("fails a run a dead worker left behind without a second proxy id", async () => {
		const { executor, row, inputs } = setup();
		const { runId } = await seedRun(test.db);
		await test.db.updateTable("runs").set({ status: "starting" }).where("id", "=", runId).execute();
		await executor.execute(runId);
		expect((await row(runId)).status).toBe("error");
		expect(inputs).toHaveLength(0);
	});

	it("never lets more than the cap be claimed, even all at once", async () => {
		const repo = createRepos(test.db).runState;
		const seeded = await Promise.all([seedRun(test.db), seedRun(test.db), seedRun(test.db)]);
		const claims = await Promise.all(seeded.map(({ runId }) => repo.claim(runId, 2)));
		expect(claims.sort()).toEqual(["claimed", "claimed", "full"]);
		await test.db.updateTable("runs").set({ status: "cancelled" }).where("status", "in", ["queued", "starting"]).execute();
	});

	it("keeps a run queued at the cap, and runs it when a slot frees up, across benchmarks", async () => {
		const { runner } = idleRunner();
		const busy = setup(runner, { MAX_CONCURRENT_RUNS: "1" });
		const first = await seedRun(test.db);
		const running = busy.executor.execute(first.runId);
		await vi.waitFor(async () => expect((await busy.row(first.runId)).status).toBe("running"));

		const { config, executor, row } = setup(createFakeRunner(), { MAX_CONCURRENT_RUNS: "1" });
		const second = await seedRun(test.db);
		expect(await executor.execute(second.runId)).toBe("full");
		const queue = createQueue(redisUrl);
		const processor = startRunProcessor(config, { runExecutor: executor } as unknown as Services, { syncMs: 50, retryMs: 50 });
		try {
			await queue.enqueueRun(second.benchmark, second.runId);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect((await row(second.runId)).status).toBe("queued");
			await requestCancel(first.runId);
			await running;
			await vi.waitFor(async () => expect((await row(second.runId)).status).toBe("done"), { timeout: 10_000 });
		} finally {
			await processor.close();
			const raw = new Queue(runQueueName(second.benchmark), { connection: { url: redisUrl } });
			await raw.obliterate({ force: true });
			await Promise.all([raw.close(), queue.close()]);
		}
	});
});
