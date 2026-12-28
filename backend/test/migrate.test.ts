import { getMigrations } from "better-auth/db/migration";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth.ts";
import { loadConfig } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createTestDb } from "./support/db.ts";

let test: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
	test = await createTestDb({ migrated: false });
});
afterAll(() => test.drop());

describe("migrations", () => {
	it("run safely when repeated and concurrent", async () => {
		await Promise.all([migrate(test.db), migrate(test.db)]);
		await migrate(test.db);
		const { rows } = await sql<{ table_name: string }>`
			select table_name from information_schema.tables where table_schema = 'public'`.execute(test.db);
		expect(rows.map((row) => row.table_name)).toEqual(
			expect.arrayContaining(
				["user", "session", "account", "verification", "benchmarks", "challenges", "models", "run_requests", "runs", "audit_log"],
			),
		);
	});

	it("leave nothing for better-auth to create", async () => {
		const config = loadConfig({
			DATABASE_URL: test.url,
			REDIS_URL: "redis://localhost:6379",
			BETTER_AUTH_SECRET: "x".repeat(32),
			BETTER_AUTH_URL: "http://localhost:3000",
			GATEWAY_URL: "http://gateway:3000",
		});
		const { toBeCreated, toBeAdded } = await getMigrations(createAuth(config, test.db).options);
		expect(toBeCreated).toEqual([]);
		expect(toBeAdded).toEqual([]);
	});

	it("reject a ready benchmark without a pinned image", async () => {
		const user = await test.db
			.insertInto("user")
			.values({ name: "a", email: "a@example.com", emailVerified: true })
			.returning(["id", "role"])
			.executeTakeFirstOrThrow();
		expect(user.role).toBe("user");
		const row = { git_url: "g", ref: "main", registered_by: user.id };
		await test.db.insertInto("benchmarks").values({ ...row, status: "loading" }).execute();
		await expect(test.db.insertInto("benchmarks").values({ ...row, status: "ready" }).execute()).rejects.toThrow(
			/benchmarks_ready_is_complete/,
		);
	});
});
