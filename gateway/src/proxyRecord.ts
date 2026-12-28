import { z } from "zod";

// Mirrors backend/src/contracts/proxy.ts; contracts/fixtures/proxy-record.json keeps them equal.
export const proxyRecordSchema = z.strictObject({
	runId: z.uuid(),
	modelName: z.string().min(1),
	apiType: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
	maxCalls: z.number().int().positive(),
});
export type ProxyRecord = z.infer<typeof proxyRecordSchema>;

export const proxyKey = (proxyId: string) => `proxy:${proxyId}`;
export const proxyCallsKey = (proxyId: string) => `proxy:${proxyId}:calls`;
