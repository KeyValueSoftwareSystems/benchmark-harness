import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseEnv } from "node:util";
import { Redis } from "ioredis";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFakeLitellm } from "../../deploy/fake-litellm/server.ts";
import { createGateway } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { type ProxyRecord, proxyCallsKey, proxyKey } from "../src/proxyRecord.ts";

const envFile = new URL("../../deploy/.env", import.meta.url);
// Only the Redis port is read: tests must never see the LiteLLM key.
const port = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")).REDIS_PORT : undefined;
const redisUrl = process.env.TEST_REDIS_URL ?? `redis://127.0.0.1:${port ?? 6380}`;
const KEY = "sk-upstream-key-123456";

const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
const servers: Server[] = [];
const ids: string[] = [];

afterEach(() => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});
afterAll(async () => {
	if (ids.length) await redis.del(...ids.flatMap((id) => [proxyKey(id), proxyCallsKey(id)]));
	redis.disconnect();
});

async function listen(server: Server): Promise<string> {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function gatewayTo(upstream: string): Promise<string> {
	const config = loadConfig({ REDIS_URL: redisUrl, LITELLM_BASE_URL: upstream, LITELLM_API_KEY: KEY });
	return listen(createGateway({ config, redis }));
}

/** A gateway in front of a scripted upstream that records what reached it. */
async function setup(handler?: RequestListener, basePath = "") {
	const seen: { url?: string; headers: IncomingMessage["headers"]; body: string }[] = [];
	const upstream = handler ? createServer(handler) : createFakeLitellm(KEY);
	upstream.prependListener("request", (req) => {
		const entry = { url: req.url, headers: req.headers, body: "" };
		seen.push(entry);
		req.on("data", (chunk) => (entry.body += chunk));
	});
	const url = await gatewayTo(`${await listen(upstream)}${basePath}`);
	return { url, seen };
}

async function mint(record: Partial<ProxyRecord> = {}, ttl = 60): Promise<string> {
	const id = randomUUID();
	ids.push(id);
	const full = { runId: randomUUID(), modelName: "m", apiType: "openai-completions", maxCalls: 50, ...record };
	await redis.set(proxyKey(id), JSON.stringify(full), "EX", ttl);
	return id;
}

function call(url: string, id: string, options: Omit<RequestInit, "body"> & { path?: string; body?: object } = {}) {
	const { path = "/v1/chat/completions", body = { model: "m" }, ...init } = options;
	return fetch(`${url}${path}`, {
		method: "POST",
		headers: { authorization: `Bearer ${id}`, "content-type": "application/json" },
		body: JSON.stringify(body),
		...init,
	});
}

describe("who may call", () => {
	it("answers 401 to a missing, unknown, expired or revoked id", async () => {
		const { url, seen } = await setup();
		const expired = await mint();
		await redis.pexpire(proxyKey(expired), 1);
		const revoked = await mint();
		expect((await call(url, revoked)).status).toBe(200);
		await redis.del(proxyKey(revoked));
		for (const id of ["", "unknown", expired, revoked]) expect((await call(url, id)).status).toBe(401);
		expect(seen).toHaveLength(1);
	});

	it("answers 403 to a wrong path, method, model or model override", async () => {
		const { url, seen } = await setup();
		const id = await mint();
		const refused = [
			call(url, id, { path: "/v1/messages" }),
			call(url, id, { path: "/key/generate" }),
			call(url, id, { method: "PUT" }),
			call(url, id, { body: { model: "expensive" } }),
			call(url, id, { body: {} }),
			call(url, id, { body: { model: "m", fallbacks: ["expensive"] } }),
			call(url, id, { body: { model: "m", api_base: "http://elsewhere" } }),
		];
		for (const response of await Promise.all(refused)) expect(response.status).toBe(403);
		expect(seen).toHaveLength(0);
	});

	it("answers 429 with Retry-After over the call cap and stops forwarding", async () => {
		const { url, seen } = await setup();
		const id = await mint({ maxCalls: 2 });
		expect((await call(url, id)).status).toBe(200);
		expect((await call(url, id)).status).toBe(200);
		const over = await call(url, id);
		expect(over.status).toBe(429);
		expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(seen).toHaveLength(2);
		expect(await redis.ttl(proxyCallsKey(id))).toBeGreaterThan(0);
	});

	it("limits concurrent calls per id", async () => {
		const held: (() => void)[] = [];
		const { url } = await setup((_req, res) => {
			held.push(() => res.end("{}"));
		});
		const id = await mint();
		const open = Array.from({ length: 8 }, () => call(url, id));
		await vi.waitFor(() => expect(held).toHaveLength(8));
		expect((await call(url, id)).status).toBe(429);
		for (const release of held) release();
		for (const response of await Promise.all(open)) expect(response.status).toBe(200);
	});

	it("rejects a body over 10 MB", async () => {
		const { url, seen } = await setup();
		const response = await call(url, await mint(), { body: { model: "m", pad: "x".repeat(10 * 1024 * 1024) } });
		expect(response.status).toBe(413);
		expect(seen).toHaveLength(0);
	});
});

describe("forwarding", () => {
	it.each([
		["openai-completions", "/v1/chat/completions", "authorization", `Bearer ${KEY}`],
		["openai-responses", "/v1/responses", "authorization", `Bearer ${KEY}`],
		["anthropic-messages", "/v1/messages", "x-api-key", KEY],
	] as const)("swaps the key and streams %s", async (apiType, path, header, value) => {
		const { url, seen } = await setup();
		const id = await mint({ apiType });
		const response = await fetch(`${url}${path}`, {
			method: "POST",
			headers: { "x-api-key": id, "anthropic-version": "2023-06-01", cookie: "c=1" },
			body: JSON.stringify({ model: "m", stream: true }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/event-stream");
		expect(await response.text()).toContain("data: ");
		expect(seen[0]?.url).toBe(path);
		expect(seen[0]?.headers[header]).toBe(value);
		expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
		expect(seen[0]?.headers.cookie).toBeUndefined();
		expect(JSON.stringify(seen[0])).not.toContain(id);
	});

	it.each(["", "/", "/v1", "/v1/", "/llm", "/llm/v1/"])("joins base %j and an unprefixed path", async (basePath) => {
		const { url, seen } = await setup((_req, res) => res.end("{}"), basePath);
		expect((await call(url, await mint(), { path: "/chat/completions?x=1" })).status).toBe(200);
		expect(seen[0]?.url).toBe(`${basePath.startsWith("/llm") ? "/llm" : ""}/v1/chat/completions`);
	});

	it("forwards the body it checked when keys repeat", async () => {
		const { url, seen } = await setup();
		const response = await fetch(`${url}/v1/chat/completions`, {
			method: "POST",
			headers: { authorization: `Bearer ${await mint()}` },
			body: '{"model":"expensive","model":"m"}',
		});
		expect(response.status).toBe(200);
		expect(seen[0]?.body).toBe('{"model":"m"}');
	});

	it("passes events through as they arrive and lets an open stream outlive revocation", async () => {
		let finish = () => {};
		const { url } = await setup((_req, res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("data: one\n\n");
			finish = () => res.end("data: two\n\n");
		});
		const id = await mint();
		const reader = (await call(url, id)).body!.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: one\n\n");
		await redis.del(proxyKey(id));
		expect((await call(url, id)).status).toBe(401);
		finish();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: two\n\n");
	});

	it("closes the upstream when the client aborts", async () => {
		let closed = false;
		const { url } = await setup((_req, res) => {
			res.on("close", () => (closed = true));
			res.write("data: one\n\n");
		});
		const abort = new AbortController();
		const response = await call(url, await mint(), { signal: abort.signal });
		await response.body!.getReader().read();
		abort.abort();
		await vi.waitFor(() => expect(closed).toBe(true));
	});

	it("passes upstream errors through without key material or internal headers", async () => {
		const { url } = await setup((_req, res) => {
			res.writeHead(429, { "content-type": "application/json", "retry-after": "7", "x-litellm-key-spend": "9" });
			res.end(`{"error":"key ${KEY} or sk-otherkey999 over budget"}`);
		});
		const response = await call(url, await mint());
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("7");
		expect(response.headers.get("x-litellm-key-spend")).toBeNull();
		expect(await response.text()).toBe('{"error":"key [redacted] or [redacted] over budget"}');
	});

	it("answers 502 to a redirect or a dead upstream and 504 to a stalled one", async () => {
		const redirect = await setup((_req, res) => res.writeHead(302, { location: "http://elsewhere" }).end());
		expect((await call(redirect.url, await mint(), { redirect: "manual" })).status).toBe(502);
		expect((await call(await gatewayTo("http://127.0.0.1:1"), await mint())).status).toBe(502);
		const stalled = await setup(() => {});
		expect((await call(stalled.url, await mint({}, 1))).status).toBe(504);
	});

	it("logs the run without keys, ids, headers or bodies", async () => {
		const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			const { url } = await setup();
			const runId = randomUUID();
			const id = await mint({ runId });
			await (await call(url, id, { body: { model: "m", prompt: "private words" } })).text();
			await vi.waitFor(() => expect(write.mock.calls.join()).toContain(runId));
			const logged = write.mock.calls.join();
			expect(logged).toMatch(/"status":200,"durationMs":\d+,"bytes":[1-9]/);
			for (const secret of [KEY, id, "private words", "Hello from"]) expect(logged).not.toContain(secret);
		} finally {
			write.mockRestore();
		}
	});
});
