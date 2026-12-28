import { betterAuth } from "better-auth";
import type { Config } from "../config.ts";
import type { Db } from "../db/kysely.ts";

export function createAuth(config: Config, db: Db) {
	return betterAuth({
		database: { db, type: "postgres" },
		secret: config.BETTER_AUTH_SECRET,
		baseURL: config.BETTER_AUTH_URL,
		user: {
			additionalFields: {
				role: { type: "string", required: true, defaultValue: "user", input: false },
				lastLoginAt: { type: "date", required: false, fieldName: "last_login_at", input: false },
			},
		},
		advanced: { database: { generateId: "uuid" } },
	});
}

export type Auth = ReturnType<typeof createAuth>;
