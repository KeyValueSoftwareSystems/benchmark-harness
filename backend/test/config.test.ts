import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

const valid = {
	DATABASE_URL: "postgres://u:p@localhost:5432/db",
	REDIS_URL: "redis://localhost:6379",
	BETTER_AUTH_SECRET: "x".repeat(32),
	BETTER_AUTH_URL: "http://localhost:3000",
	GATEWAY_URL: "http://gateway:3000",
};

describe("config", () => {
	it("applies defaults and treats empty strings as unset", () => {
		const config = loadConfig({ ...valid, GOOGLE_CLIENT_ID: "", ADMIN_EMAILS: " A@x.com, b@x.com " });
		expect(config.PORT).toBe(3000);
		expect(config.GOOGLE_CLIENT_ID).toBeUndefined();
		expect(config.ADMIN_EMAILS).toEqual(["a@x.com", "b@x.com"]);
	});

	it("names the bad variable without echoing its value", () => {
		const run = () => loadConfig({ ...valid, BETTER_AUTH_SECRET: "hunter2" });
		expect(run).toThrow(/BETTER_AUTH_SECRET/);
		expect(run).not.toThrow(/hunter2/);
	});

	it("stops the service on bad env", () => {
		const server = new URL("../src/server.ts", import.meta.url).pathname;
		const child = spawnSync(process.execPath, ["--experimental-strip-types", server], {
			env: { PATH: process.env.PATH },
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(child.status).not.toBe(0);
		expect(child.stderr).toMatch(/DATABASE_URL/);
		// Starting the server takes several seconds on a busy machine.
	}, 40_000);
});
