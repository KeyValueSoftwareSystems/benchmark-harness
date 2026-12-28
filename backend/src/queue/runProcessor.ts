import { DelayedError, Worker } from "bullmq";
import type { Config } from "../config.ts";
import { runJobSchema, runQueueName } from "../contracts/queue.ts";
import { log } from "../lib/log.ts";
import type { Services } from "../services/index.ts";

export function startRunProcessor(config: Config, services: Services, { syncMs = 5000, retryMs = 2000 }: { syncMs?: number; retryMs?: number } = {}) {
	const workers = new Map<string, Worker>();
	let closed = false;

	// Polled: benchmarks are registered while the worker is running.
	async function sync(): Promise<void> {
		for (const { name, concurrency } of await services.runExecutor.queues()) {
			if (closed) return;
			const existing = workers.get(name);
			if (existing) {
				existing.concurrency = concurrency;
				continue;
			}
			const worker = new Worker(
				runQueueName(name),
				async (job, token) => {
					if ((await services.runExecutor.execute(runJobSchema.parse(job.data).runId)) !== "full") return;
					await job.moveToDelayed(Date.now() + retryMs, token);
					throw new DelayedError();
				},
				{ connection: { url: config.REDIS_URL, maxRetriesPerRequest: null }, concurrency },
			);
			worker.on("error", (error) => log.warn("run worker error", { benchmark: name, error }));
			worker.on("failed", (job, error) => log.error("run job failed", { runId: job?.id, error }));
			workers.set(name, worker);
		}
	}

	let syncing = Promise.resolve();
	const tick = () => {
		syncing = sync().catch((error) => log.warn("run queue sync failed", { error }));
	};
	tick();
	const timer = setInterval(tick, syncMs);

	return {
		async close(): Promise<void> {
			closed = true;
			clearInterval(timer);
			await syncing;
			await Promise.all([...workers.values()].map((worker) => worker.close()));
		},
	};
}
