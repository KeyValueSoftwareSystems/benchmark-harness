import { z } from "zod";

export const LOAD_QUEUE = "load";
// BullMQ rejects ":" in queue names.
export const runQueueName = (benchmarkName: string) => `run-${benchmarkName}`;

export const loadJobSchema = z.strictObject({ benchmarkId: z.uuid() });
export type LoadJob = z.infer<typeof loadJobSchema>;

/** The job id is the run id, so enqueueing a run twice is a no-op. */
export const runJobSchema = z.strictObject({ runId: z.uuid() });
export type RunJob = z.infer<typeof runJobSchema>;
