import type { AgentState, RunInput, Runner } from "./runner.ts";

// Small on purpose: against a real LiteLLM this call costs money.
const MAX_TOKENS = 256;

function request(input: RunInput, prompt: string): { path: string; body: object } {
	const model = input.model.modelName;
	const messages = [{ role: "user", content: prompt }];
	switch (input.model.apiType) {
		case "openai-completions":
			return { path: "/v1/chat/completions", body: { model, messages, max_tokens: MAX_TOKENS } };
		case "openai-responses":
			return { path: "/v1/responses", body: { model, input: prompt, max_output_tokens: MAX_TOKENS } };
		case "anthropic-messages":
			return { path: "/v1/messages", body: { model, messages, max_tokens: MAX_TOKENS } };
	}
}

interface Block {
	text?: string;
}

interface Reply {
	choices?: { message?: { content?: string } }[];
	output?: { content?: Block[] }[];
	content?: Block[];
	usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
}

async function ask(input: RunInput, prompt: string, signal: AbortSignal) {
	const started = Date.now();
	const { path, body } = request(input, prompt);
	const response = await fetch(`${input.gatewayUrl.replace(/\/+$/, "")}${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${input.proxyId}`,
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify(body),
		signal,
	});
	if (!response.ok) throw new Error(`model call failed with status ${response.status}`);
	const reply = (await response.json()) as Reply;
	const blocks = reply.content ?? reply.output?.flatMap((item) => item.content ?? []);
	const text = reply.choices?.[0]?.message?.content ?? blocks?.map((block) => block.text ?? "").join("") ?? "";
	const inputTokens = reply.usage?.prompt_tokens ?? reply.usage?.input_tokens ?? 0;
	const outputTokens = reply.usage?.completion_tokens ?? reply.usage?.output_tokens ?? 0;
	const { pricing } = input.model;
	return {
		submission: text.trim(),
		turns: 1,
		durationMs: Date.now() - started,
		inputTokens,
		outputTokens,
		costUsd: (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000,
	};
}

/** Stands in for the k3s Job: one model call through the gateway, the reply is the submission. */
export function createFakeRunner(): Runner {
	return {
		async start(input) {
			const abort = new AbortController();
			let state: AgentState = { status: "idle" };
			let result: unknown;
			return {
				async prompt(prompt) {
					state = { status: "running" };
					ask(input, prompt, abort.signal).then(
						(answer) => {
							result = answer;
							state = { status: "done" };
						},
						(error: Error) => {
							state = { status: "error", error: error.message };
						},
					);
				},
				state: async () => state,
				result: async () => result,
				stop: async () => abort.abort(),
			};
		},
	};
}
