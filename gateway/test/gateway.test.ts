import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseEnv } from "node:util";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import fixture from "../../contracts/fixtures/proxy-record.json" with { type: "json" };
import { createFakeLitellm } from "../../deploy/fake-litellm/server.ts";
import { createGateway } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { proxyCallsKey, proxyKey, proxyRecordSchema } from "../src/proxyRecord.ts";
import { assertNotMetadata } from "../src/upstream.ts";

const envFile = new URL("../../deploy/.env", import.meta.url);
// Only the Redis port is read: tests must never see the LiteLLM key.
const port = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")).REDIS_PORT : undefined;
const redisUrl = process.env.TEST_REDIS_URL ?? `redis://127.0.0.1:${port ?? 6380}`;
const config = loadConfig({ REDIS_URL: redisUrl, LITELLM_BASE_URL: "http://fake", LITELLM_API_KEY: "fake-key" });

const clients: Redis[] = [];
const servers: Server[] = [];
afterAll(() => {
	for (const client of clients) client.disconnect();
	for (const server of servers) server.close();
});

async function listen(server: Server): Promise<string> {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function gateway(url: string): Promise<string> {
	const redis = new Redis(url, { maxRetriesPerRequest: 1 });
	redis.on("error", () => {});
	clients.push(redis);
	return listen(createGateway({ config, redis }));
}

describe("gateway", () => {
	it("matches the shared proxy record fixture", () => {
		expect(proxyRecordSchema.parse(fixture.record)).toEqual(fixture.record);
		expect(proxyKey(fixture.proxyId)).toBe(fixture.key);
		expect(proxyCallsKey(fixture.proxyId)).toBe(fixture.callsKey);
	});

	it("reports readiness from Redis", async () => {
		const up = await gateway(redisUrl);
		expect((await fetch(`${up}/readyz`)).status).toBe(200);
		const down = await gateway("redis://127.0.0.1:1");
		expect((await fetch(`${down}/healthz`)).status).toBe(200);
		expect((await fetch(`${down}/readyz`)).status).toBe(503);
	});

	it("stops the service on bad env without printing the key", () => {
		const server = new URL("../src/server.ts", import.meta.url).pathname;
		const child = spawnSync(process.execPath, ["--experimental-strip-types", server], {
			env: { PATH: process.env.PATH, LITELLM_API_KEY: "secret-value" },
			encoding: "utf8",
			timeout: 10_000,
		});
		expect(child.status).not.toBe(0);
		expect(child.stderr).toMatch(/LITELLM_BASE_URL/);
		expect(child.stderr).not.toContain("secret-value");
	});
});

describe("fake LiteLLM", () => {
	it.each(["/v1/chat/completions", "/v1/responses", "/v1/messages"])("serves and streams %s", async (path) => {
		const url = `${await listen(createFakeLitellm("k"))}${path}`;
		const call = (stream: boolean, key: string) =>
			fetch(url, { method: "POST", headers: { "x-api-key": key }, body: JSON.stringify({ model: "m", stream }) });
		expect((await call(false, "wrong")).status).toBe(401);
		expect(await (await call(false, "k")).json()).toMatchObject({ model: "m" });
		const streamed = await call(true, "k");
		expect(streamed.headers.get("content-type")).toBe("text/event-stream");
		expect(await streamed.text()).toContain("data: ");
	});
});

describe("upstream address", () => {
	it("refuses cloud metadata and accepts private addresses", async () => {
		for (const url of ["http://169.254.169.254", "http://[fd00:ec2::254]:80", "http://[::ffff:169.254.169.254]"]) {
			await expect(assertNotMetadata(url)).rejects.toThrow("metadata");
		}
		await expect(assertNotMetadata("http://10.1.2.3:4000")).resolves.toBeUndefined();
	});
});

describe("base URL", () => {
	it.each(["", "/", "/v1", "/v1/"])("drops a trailing %j", (suffix) => {
		const env = { REDIS_URL: redisUrl, LITELLM_BASE_URL: `http://llm:4000/proxy${suffix}`, LITELLM_API_KEY: "k" };
		expect(loadConfig(env).LITELLM_BASE_URL).toBe("http://llm:4000/proxy");
	});
});
