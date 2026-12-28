import { z } from "zod";
import { apiTypes } from "./proxy.ts";

/** `runs.settings_snapshot`: written when a run is created, read by the worker. */
export const settingsSnapshotSchema = z.object({
	modelName: z.string().min(1),
	apiType: z.enum(apiTypes),
	thinkingLevel: z.string().nullable(),
	pricing: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }),
	contextWindow: z.number().int().positive(),
	maxOutputTokens: z.number().int().positive(),
});
export type SettingsSnapshot = z.infer<typeof settingsSnapshotSchema>;
