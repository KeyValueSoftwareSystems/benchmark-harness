import { type IncomingHttpHeaders, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
import type { Redis } from "ioredis";
import type { Config } from "./config.ts";
import { log, SECRET_VALUE } from "./log.ts";
import { type ProxyRecord, proxyCallsKey, proxyKey, proxyRecordSchema } from "./proxyRecord.ts";

export interface ProxyDeps {
	config: Config;
	redis: Redis;
}

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_CONCURRENT_PER_ID = 8;
const MAX_ERROR_BYTES = 64 * 1024;
const PATHS: Record<ProxyRecord["apiType"], string> = {
	"openai-completions": "/v1/chat/completions",
	"openai-responses": "/v1/responses",
	"anthropic-messages": "/v1/messages",
};
// LiteLLM body fields that would use another model or upstream than the one checked.
const OVERRIDE_FIELD = /fallbacks$|^(api_base|api_key|base_url|model_list|user_config|mock_response)$/;
const REQUEST_HEADERS = ["content-type", "accept", "anthropic-version", "anthropic-beta", "openai-beta"];
// An allowlist: LiteLLM's other headers reveal spend, budgets and upstream addresses.
const RESPONSE_HEADERS = ["content-type", "content-length", "content-encoding", "cache-control", "retry-after", "x-request-id", "request-id"];

function fail(res: ServerResponse, status: number, code: string, retryAfter?: number): void {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (retryAfter) headers["retry-after"] = String(retryAfter);
	res.writeHead(status, headers).end(JSON.stringify({ error: { code } }));
}

function proxyIdOf(headers: IncomingHttpHeaders): string | undefined {
	const bearer = headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
	return bearer ?? (headers["x-api-key"] as string | undefined);
}

function pick(headers: IncomingHttpHeaders, names: string[]): Record<string, string | string[]> {
	return Object.fromEntries(names.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])));
}

async function readUpTo(stream: IncomingMessage, limit: number): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream) {
		size += (chunk as Buffer).length;
		if (size > limit) return null;
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

function parseBody(raw: Buffer): Record<string, unknown> | null {
	try {
		const body: unknown = JSON.parse(raw.toString());
		return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export function createProxyHandler({ config, redis }: ProxyDeps) {
	const inFlight = new Map<string, number>();

	async function forward(
		req: IncomingMessage,
		res: ServerResponse,
		record: ProxyRecord,
		body: Buffer,
		signal: AbortSignal,
		count: (bytes: number) => void,
	) {
		const url = `${config.LITELLM_BASE_URL}${PATHS[record.apiType]}`;
		const headers = {
			...pick(req.headers, REQUEST_HEADERS),
			"content-length": String(body.length),
			...(record.apiType === "anthropic-messages"
				? { "x-api-key": config.LITELLM_API_KEY }
				: { authorization: `Bearer ${config.LITELLM_API_KEY}` }),
		};
		const send = url.startsWith("https:") ? httpsRequest : httpRequest;
		const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
			send(url, { method: "POST", headers, signal }, resolve).on("error", reject).end(body);
		});
		const status = upstream.statusCode ?? 502;
		// Never hand the agent a redirect: its SDK would follow it with the proxy id.
		if (status >= 300 && status < 400) {
			upstream.destroy();
			return fail(res, 502, "bad_gateway");
		}
		if (status >= 400) {
			const text = (await readUpTo(upstream, MAX_ERROR_BYTES))?.toString() ?? "";
			const safe = text.replaceAll(config.LITELLM_API_KEY, "[redacted]").replace(SECRET_VALUE, "[redacted]");
			const { "content-length": _, ...kept } = pick(upstream.headers, RESPONSE_HEADERS);
			res.writeHead(status, kept).end(safe);
			return;
		}
		res.writeHead(status, pick(upstream.headers, RESPONSE_HEADERS));
		res.flushHeaders();
		upstream.on("data", (chunk: Buffer) => count(chunk.length));
		await pipeline(upstream, res);
	}

	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const started = Date.now();
		const gone = new AbortController();
		let record: ProxyRecord | undefined;
		let bytes = 0;
		res.once("close", () => {
			if (!res.writableFinished) gone.abort();
			log.info("request", {
				runId: record?.runId,
				modelName: record?.modelName,
				status: res.statusCode,
				durationMs: Date.now() - started,
				bytes,
			});
		});

		const id = proxyIdOf(req.headers);
		if (!id) return fail(res, 401, "unauthorized");
		const [stored, ttlMs] = await Promise.all([redis.get(proxyKey(id)), redis.pttl(proxyKey(id))]);
		if (!stored || ttlMs <= 0) return fail(res, 401, "unauthorized");
		record = proxyRecordSchema.parse(JSON.parse(stored));

		const path = req.url?.split("?")[0];
		const allowed = PATHS[record.apiType];
		if (req.method !== "POST" || (path !== allowed && path !== allowed.slice("/v1".length))) {
			return fail(res, 403, "forbidden");
		}

		const open = inFlight.get(id) ?? 0;
		if (open >= MAX_CONCURRENT_PER_ID) return fail(res, 429, "too_many_requests", 1);
		inFlight.set(id, open + 1);
		try {
			const counted = await redis.multi().incr(proxyCallsKey(id)).pexpire(proxyCallsKey(id), ttlMs, "NX").exec();
			const [error, calls] = counted?.[0] ?? [new Error("call count failed"), 0];
			if (error) throw error;
			// The cap never resets, so tell the SDK to wait out the id rather than retry.
			if ((calls as number) > record.maxCalls) return fail(res, 429, "call_cap", Math.ceil(ttlMs / 1000));

			const raw = await readUpTo(req, MAX_BODY_BYTES);
			if (!raw) return fail(res.setHeader("connection", "close"), 413, "too_large");
			const body = parseBody(raw);
			if (!body || body.model !== record.modelName || Object.keys(body).some((key) => OVERRIDE_FIELD.test(key))) {
				return fail(res, 403, "forbidden");
			}

			const signal = AbortSignal.any([gone.signal, AbortSignal.timeout(ttlMs)]);
			try {
				// Re-serialised so LiteLLM reads exactly the body that was checked (e.g. duplicate keys).
				await forward(req, res, record, Buffer.from(JSON.stringify(body)), signal, (size) => {
					bytes += size;
				});
			} catch (error) {
				if (gone.signal.aborted) return;
				log.warn("upstream failed", { runId: record.runId, error });
				if (res.headersSent) res.destroy();
				else if (signal.aborted) fail(res, 504, "gateway_timeout");
				else fail(res, 502, "bad_gateway");
			}
		} finally {
			const left = (inFlight.get(id) ?? 1) - 1;
			if (left > 0) inFlight.set(id, left);
			else inFlight.delete(id);
		}
	};
}
