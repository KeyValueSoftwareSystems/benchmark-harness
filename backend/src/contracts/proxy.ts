import { z } from "zod";

// Mirrored in gateway/src/proxyRecord.ts; contracts/fixtures/proxy-record.json keeps them equal.
export const apiTypes = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
export type ApiType = (typeof apiTypes)[number];

export const proxyRecordSchema = z.strictObject({
	runId: z.uuid(),
	modelName: z.string().min(1),
	apiType: z.enum(apiTypes),
	maxCalls: z.number().int().positive(),
});
export type ProxyRecord = z.infer<typeof proxyRecordSchema>;

export const proxyKey = (proxyId: string) => `proxy:${proxyId}`;
export const proxyCallsKey = (proxyId: string) => `proxy:${proxyId}:calls`;
