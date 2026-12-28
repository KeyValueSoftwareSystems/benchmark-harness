import { createServer, type Server } from "node:http";

type Event = [name: string | null, data: unknown];

const TEXT = "Hello from the fake LiteLLM.";

// Minimal replies per API type: whole body, or the same text as SSE events.
function reply(path: string, model: string): { body: unknown; events: Event[] } | null {
	const words = TEXT.split(/(?<= )/);
	if (path === "/v1/chat/completions") {
		const usage = { prompt_tokens: 1, completion_tokens: words.length, total_tokens: 1 + words.length };
		const chunk = (delta: object, finish: string | null) =>
			({ id: "fake", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] });
		return {
			body: {
				id: "fake",
				object: "chat.completion",
				model,
				choices: [{ index: 0, message: { role: "assistant", content: TEXT }, finish_reason: "stop" }],
				usage,
			},
			events: [
				...words.map((content): Event => [null, chunk({ content }, null)]),
				[null, { ...chunk({}, "stop"), usage }],
				[null, "[DONE]"],
			],
		};
	}
	if (path === "/v1/responses") {
		const response = {
			id: "fake",
			object: "response",
			model,
			status: "completed",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: TEXT }] }],
			usage: { input_tokens: 1, output_tokens: words.length, total_tokens: 1 + words.length },
		};
		return {
			body: response,
			events: [
				...words.map((delta): Event => ["response.output_text.delta", { type: "response.output_text.delta", delta }]),
				["response.completed", { type: "response.completed", response }],
			],
		};
	}
	if (path === "/v1/messages") {
		const message = {
			id: "fake",
			type: "message",
			role: "assistant",
			model,
			content: [{ type: "text", text: TEXT }],
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: words.length },
		};
		const event = (type: string, data: object): Event => [type, { type, ...data }];
		return {
			body: message,
			events: [
				event("message_start", { message: { ...message, content: [] } }),
				event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
				...words.map((text) => event("content_block_delta", { index: 0, delta: { type: "text_delta", text } })),
				event("content_block_stop", { index: 0 }),
				event("message_delta", { delta: { stop_reason: "end_turn" }, usage: message.usage }),
				event("message_stop", {}),
			],
		};
	}
	return null;
}

export function createFakeLitellm(apiKey: string): Server {
	return createServer(async (req, res) => {
		const send = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		};
		if (req.method === "GET" && req.url === "/healthz") return send(200, { status: "ok" });
		if (req.headers.authorization !== `Bearer ${apiKey}` && req.headers["x-api-key"] !== apiKey) {
			return send(401, { error: { message: "bad key" } });
		}
		let body: { model?: string; stream?: boolean };
		try {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			body = JSON.parse(Buffer.concat(chunks).toString()) ?? {};
		} catch {
			return send(400, { error: { message: "bad body" } });
		}
		const answer = req.method === "POST" ? reply(req.url?.split("?")[0] ?? "", body.model ?? "fake-model") : null;
		if (!answer) return send(404, { error: { message: "not found" } });
		if (!body.stream) return send(200, answer.body);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		for (const [name, data] of answer.events) {
			const text = typeof data === "string" ? data : JSON.stringify(data);
			res.write(`${name ? `event: ${name}\n` : ""}data: ${text}\n\n`);
		}
		res.end();
	});
}

if (import.meta.main) {
	createFakeLitellm(process.env.FAKE_API_KEY ?? "fake-key").listen(4000);
	process.once("SIGTERM", () => process.exit(0));
}
