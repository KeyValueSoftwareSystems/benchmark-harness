import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { log } from "../lib/log.ts";
import type { Database } from "./schema.ts";

export type Db = Kysely<Database>;

export function createDb(connectionString: string): Db {
	const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 2000 });
	// An idle client dropped by the server would otherwise crash the process.
	pool.on("error", (error) => log.warn("postgres connection lost", { error }));
	return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
