import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { afterAll, describe, expect, it } from "vitest";
import { runQueueName } from "../src/contracts/queue.ts";
import { createQueue } from "../src/infra/queue.ts";
import { redisUrl } from "./support/env.ts";

const benchmark = `test-${randomUUID()}`;
const queue = createQueue(redisUrl);
const raw = new Queue(runQueueName(benchmark), { connection: { url: redisUrl } });

afterAll(async () => {
	await raw.obliterate({ force: true });
	await Promise.all([raw.close(), queue.close()]);
});

describe("run queue", () => {
	it("cannot use ':' in a queue name", () => {
		expect(() => new Queue("run:x", { connection: { url: redisUrl } })).toThrow(/cannot contain :/);
	});

	it("keeps one job per run id and can remove it", async () => {
		const runId = randomUUID();
		await queue.enqueueRun(benchmark, runId);
		await queue.enqueueRun(benchmark, runId);
		expect(await raw.getWaitingCount()).toBe(1);
		expect((await raw.getJob(runId))?.data).toEqual({ runId });
		await queue.removeRun(benchmark, runId);
		expect(await raw.getWaitingCount()).toBe(0);
	});
});
