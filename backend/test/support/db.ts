import { randomBytes } from "node:crypto";
import { sql } from "kysely";
import { createDb } from "../../src/db/kysely.ts";
import { migrate } from "../../src/db/migrate.ts";
import { postgresUrl } from "./env.ts";

// A database per test file, so files can run in parallel and never touch dev data.
export async function createTestDb({ migrated = true } = {}) {
	const name = `test_${randomBytes(6).toString("hex")}`;
	const admin = createDb(postgresUrl);
	await sql`create database ${sql.id(name)}`.execute(admin);
	const url = new URL(postgresUrl);
	url.pathname = `/${name}`;
	const db = createDb(url.href);
	if (migrated) await migrate(db);
	const drop = async () => {
		await db.destroy();
		await sql`drop database ${sql.id(name)} with (force)`.execute(admin);
		await admin.destroy();
	};
	return { db, url: url.href, drop };
}
