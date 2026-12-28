import { Worker } from "bullmq";
import type { Config } from "../config.ts";
import { LOAD_QUEUE, loadJobSchema } from "../contracts/queue.ts";
import { log } from "../lib/log.ts";
import type { Services } from "../services/index.ts";

export function startLoadProcessor(config: Config, services: Services) {
	const worker = new Worker(LOAD_QUEUE, async (job) => services.benchmark.load(loadJobSchema.parse(job.data).benchmarkId), {
		connection: { url: config.REDIS_URL, maxRetriesPerRequest: null },
	});
	worker.on("error", (error) => log.warn("load worker error", { error }));
	worker.on("failed", (job, error) => log.error("load job failed", { jobId: job?.id, error }));
	return { close: (): Promise<void> => worker.close() };
}
