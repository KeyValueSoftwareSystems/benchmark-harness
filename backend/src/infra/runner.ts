import { z } from "zod";
import type { SettingsSnapshot } from "../contracts/settings.ts";

export interface RunInput {
	runId: string;
	challengeKey: string;
	context: unknown;
	image: string;
	imageDigest: string;
	spec: unknown;
	gatewayUrl: string;
	proxyId: string;
	model: SettingsSnapshot;
}

export type AgentState = { status: "idle" | "running" | "done" } | { status: "error"; error?: string };

const count = z.number().int().nonnegative();

/** What `GET /result` returns; see specs/runtime.md. */
export const agentResultSchema = z.object({
	submission: z.string().optional(),
	score: z.number().optional(),
	details: z.record(z.string(), z.unknown()).optional(),
	turns: count,
	durationMs: count,
	inputTokens: count,
	outputTokens: count,
	costUsd: z.number().nonnegative(),
	traceId: z.string().optional(),
});

export interface Agent {
	/** Resolves once the agent has accepted the prompt, not when it finishes. */
	prompt(prompt: string): Promise<void>;
	state(): Promise<AgentState>;
	/** Untrusted: validate with agentResultSchema. */
	result(): Promise<unknown>;
	stop(): Promise<void>;
}

/** Starts the agent for one run; the k3s implementation arrives in stage 2. */
export interface Runner {
	start(input: RunInput): Promise<Agent>;
}
