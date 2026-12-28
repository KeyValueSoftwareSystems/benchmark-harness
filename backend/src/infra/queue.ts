import { Queue } from "bullmq";
import { LOAD_QUEUE, type LoadJob, type RunJob, runQueueName } from "../contracts/queue.ts";
import { log } from "../lib/log.ts";

const KEEP = { age: 3 * 86_400, count: 1000 };

export function createQueue(redisUrl: string) {
	const queues = new Map<string, Queue>();
	const queue = (name: string): Queue => {
		let existing = queues.get(name);
		if (!existing) {
			existing = new Queue(name, {
				connection: { url: redisUrl, maxRetriesPerRequest: 1 },
				defaultJobOptions: { removeOnComplete: KEEP, removeOnFail: KEEP },
			});
			existing.on("error", (error) => log.warn("queue connection error", { queue: name, error }));
			queues.set(name, existing);
		}
		return existing;
	};
	return {
		// No job id: reloading a failed benchmark must not be swallowed by the finished job.
		async enqueueLoad(benchmarkId: string): Promise<void> {
			await queue(LOAD_QUEUE).add("load", { benchmarkId } satisfies LoadJob);
		},
		async enqueueRun(benchmarkName: string, runId: string): Promise<void> {
			await queue(runQueueName(benchmarkName)).add("run", { runId } satisfies RunJob, { jobId: runId });
		},
		/** For cancelling a run that no worker has picked up. */
		async removeRun(benchmarkName: string, runId: string): Promise<void> {
			await queue(runQueueName(benchmarkName)).remove(runId);
		},
		async close(): Promise<void> {
			await Promise.all([...queues.values()].map((open) => open.close()));
		},
	};
}

export type JobQueue = ReturnType<typeof createQueue>;
