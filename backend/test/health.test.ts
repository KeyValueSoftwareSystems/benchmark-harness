import { sql } from "kysely";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { createDb } from "../src/db/kysely.ts";
import { createRedis } from "../src/infra/redis.ts";
import { postgresUrl, redisUrl } from "./support/env.ts";

const db = createDb(postgresUrl);
const redis = createRedis(redisUrl);
const deadDb = createDb("postgres://u:p@127.0.0.1:1/none");
const deadRedis = createRedis("redis://127.0.0.1:1");

afterAll(async () => {
	redis.disconnect();
	deadRedis.disconnect();
	await Promise.all([db.destroy(), deadDb.destroy()]);
});

const app = (database: typeof db, cache: typeof redis) =>
	createApp({ checks: { postgres: () => sql`select 1`.execute(database), redis: () => cache.ping() } });

describe("health", () => {
	it("is ready with Postgres and Redis", async () => {
		await request(app(db, redis)).get("/healthz").expect(200);
		await request(app(db, redis)).get("/readyz").expect(200);
	});

	it.each([
		["Postgres", app(deadDb, redis)],
		["Redis", app(db, deadRedis)],
	])("is not ready without %s", async (_name, broken) => {
		await request(broken).get("/healthz").expect(200);
		await request(broken).get("/readyz").expect(503);
	});

	it("answers unknown routes and bad bodies with the error shape", async () => {
		const missing = await request(app(db, redis)).get("/nope").expect(404);
		expect(missing.body.error.code).toBe("not_found");
		const bad = await request(app(db, redis)).post("/nope").set("content-type", "application/json").send("{x").expect(400);
		expect(bad.body.error.code).toBe("invalid");
	});
});
