import { type Kysely, sql } from "kysely";

const uuidPk = sql`gen_random_uuid()`;
const now = sql`current_timestamp`;

// Column names and types follow better-auth 1.7; test/migrate.test.ts fails if they drift.
export async function up(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.createTable("user")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("name", "text", (c) => c.notNull())
		.addColumn("email", "text", (c) => c.notNull().unique())
		.addColumn("emailVerified", "boolean", (c) => c.notNull())
		.addColumn("image", "text")
		.addColumn("createdAt", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("updatedAt", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("role", "text", (c) => c.notNull().defaultTo("user").check(sql`role in ('user', 'admin')`))
		.addColumn("last_login_at", "timestamptz")
		.execute();

	await db.schema
		.createTable("session")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("expiresAt", "timestamptz", (c) => c.notNull())
		.addColumn("token", "text", (c) => c.notNull().unique())
		.addColumn("createdAt", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("updatedAt", "timestamptz", (c) => c.notNull())
		.addColumn("ipAddress", "text")
		.addColumn("userAgent", "text")
		.addColumn("userId", "uuid", (c) => c.notNull().references("user.id").onDelete("cascade"))
		.execute();

	await db.schema
		.createTable("account")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("accountId", "text", (c) => c.notNull())
		.addColumn("providerId", "text", (c) => c.notNull())
		.addColumn("userId", "uuid", (c) => c.notNull().references("user.id").onDelete("cascade"))
		.addColumn("accessToken", "text")
		.addColumn("refreshToken", "text")
		.addColumn("idToken", "text")
		.addColumn("accessTokenExpiresAt", "timestamptz")
		.addColumn("refreshTokenExpiresAt", "timestamptz")
		.addColumn("scope", "text")
		.addColumn("password", "text")
		.addColumn("createdAt", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("updatedAt", "timestamptz", (c) => c.notNull())
		.execute();

	await db.schema
		.createTable("verification")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("identifier", "text", (c) => c.notNull())
		.addColumn("value", "text", (c) => c.notNull())
		.addColumn("expiresAt", "timestamptz", (c) => c.notNull())
		.addColumn("createdAt", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("updatedAt", "timestamptz", (c) => c.notNull().defaultTo(now))
		.execute();

	await db.schema.createIndex("session_userId_idx").on("session").column("userId").execute();
	await db.schema.createIndex("account_userId_idx").on("account").column("userId").execute();
	await db.schema.createIndex("verification_identifier_idx").on("verification").column("identifier").execute();
}
