import { Router } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createContainer } from "../src/container.ts";
import { sessionOf } from "../src/contracts/session.ts";
import { createTestDb } from "./support/db.ts";
import { redisUrl } from "./support/env.ts";
import { sessionAs } from "./support/session.ts";

let test: Awaited<ReturnType<typeof createTestDb>>;
let container: ReturnType<typeof createContainer>;

beforeAll(async () => {
	test = await createTestDb();
	container = createContainer(
		loadConfig({
			DATABASE_URL: test.url,
			REDIS_URL: redisUrl,
			BETTER_AUTH_SECRET: "x".repeat(32),
			BETTER_AUTH_URL: "http://localhost:3000",
			GATEWAY_URL: "http://gateway:3000",
		}),
	);
});
afterAll(async () => {
	await container.close();
	await test.drop();
});

describe("wired app", () => {
	it("requires a session on /api and leaves auth routes to better-auth", async () => {
		const app = createApp(container.app);
		await request(app).get("/readyz").expect(200);
		const denied = await request(app).get("/api/runs").expect(401);
		expect(denied.body.error.code).toBe("unauthorized");
		const session = await request(app).get("/api/auth/get-session").expect(200);
		expect(session.body).toBeNull();
	});

	it("passes an injected session to routers", async () => {
		const router = Router().get("/whoami", (req, res) => {
			res.json(sessionOf(req));
		});
		const app = createApp({ ...container.app, resolveSession: sessionAs({ userId: "u1", role: "admin" }), routers: [router] });
		const me = await request(app).get("/api/whoami").expect(200);
		expect(me.body).toEqual({ userId: "u1", role: "admin" });
	});

	it("writes an audit row in the caller's transaction", async () => {
		const count = () => test.db.selectFrom("audit_log").selectAll().execute();
		const entry = { actorUserId: null, action: "model.create", targetType: "model", meta: { name: "m" } };
		await expect(
			container.db.transaction().execute(async (trx) => {
				await container.services.audit.record(entry, trx);
				throw new Error("roll back");
			}),
		).rejects.toThrow("roll back");
		expect(await count()).toEqual([]);
		await container.services.audit.record(entry);
		expect(await count()).toMatchObject([{ action: "model.create", meta: { name: "m" } }]);
	});
});
