import { type Kysely, sql } from "kysely";

const uuidPk = sql`gen_random_uuid()`;
const now = sql`current_timestamp`;

export async function up(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.createTable("benchmarks")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		// Unknown until the load job has cloned the repo.
		.addColumn("name", "text")
		.addColumn("title", "text")
		.addColumn("description", "text")
		.addColumn("git_url", "text", (c) => c.notNull())
		.addColumn("ref", "text", (c) => c.notNull())
		.addColumn("commit_sha", "text")
		.addColumn("image", "text")
		.addColumn("image_digest", "text")
		.addColumn("spec", "jsonb")
		.addColumn("status", "text", (c) => c.notNull().check(sql`status in ('loading', 'ready', 'failed')`))
		.addColumn("load_error", "text")
		.addColumn("registered_by", "uuid", (c) => c.notNull().references("user.id"))
		.addColumn("created_at", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addUniqueConstraint("benchmarks_name_commit_key", ["name", "commit_sha"])
		.addCheckConstraint(
			"benchmarks_ready_is_complete",
			sql`status <> 'ready' or num_nulls(name, commit_sha, image, image_digest, spec) = 0`,
		)
		.execute();

	await db.schema
		.createTable("challenges")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("benchmark_id", "uuid", (c) => c.notNull().references("benchmarks.id").onDelete("cascade"))
		.addColumn("key", "text", (c) => c.notNull())
		.addColumn("title", "text", (c) => c.notNull())
		.addColumn("prompt", "text", (c) => c.notNull())
		.addColumn("tags", sql`text[]`, (c) => c.notNull().defaultTo(sql`'{}'`))
		.addColumn("context", "jsonb")
		.addColumn("answer", "text")
		.addUniqueConstraint("challenges_benchmark_key", ["benchmark_id", "key"])
		.execute();

	await db.schema
		.createTable("models")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("model_name", "text", (c) => c.notNull().unique())
		.addColumn("display_name", "text")
		.addColumn("api_type", "text", (c) =>
			c.notNull().check(sql`api_type in ('openai-completions', 'openai-responses', 'anthropic-messages')`),
		)
		.addColumn("thinking_level", "text")
		.addColumn("pricing", "jsonb", (c) => c.notNull())
		.addColumn("context_window", "integer", (c) => c.notNull())
		.addColumn("max_output_tokens", "integer", (c) => c.notNull())
		.addColumn("archived", "boolean", (c) => c.notNull().defaultTo(false))
		.addColumn("created_at", "timestamptz", (c) => c.notNull().defaultTo(now))
		.execute();

	await db.schema
		.createTable("run_requests")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("user_id", "uuid", (c) => c.notNull().references("user.id"))
		.addColumn("model_id", "uuid", (c) => c.notNull().references("models.id"))
		.addColumn("benchmark_id", "uuid", (c) => c.notNull().references("benchmarks.id"))
		.addColumn("challenge_keys", sql`text[]`, (c) => c.notNull())
		.addColumn("request_id", "text", (c) => c.notNull().unique())
		.addColumn("created_at", "timestamptz", (c) => c.notNull().defaultTo(now))
		.execute();

	await db.schema
		.createTable("runs")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("request_id", "uuid", (c) => c.notNull().references("run_requests.id"))
		.addColumn("user_id", "uuid", (c) => c.notNull().references("user.id"))
		.addColumn("model_id", "uuid", (c) => c.notNull().references("models.id"))
		.addColumn("model_name_snapshot", "text", (c) => c.notNull())
		.addColumn("settings_snapshot", "jsonb", (c) => c.notNull())
		.addColumn("benchmark_id", "uuid", (c) => c.notNull().references("benchmarks.id"))
		.addColumn("challenge_id", "uuid", (c) => c.notNull().references("challenges.id"))
		.addColumn("status", "text", (c) =>
			c
				.notNull()
				.defaultTo("queued")
				.check(sql`status in ('queued', 'starting', 'running', 'done', 'error', 'cancelled', 'timeout')`),
		)
		.addColumn("cancel_requested", "boolean", (c) => c.notNull().defaultTo(false))
		.addColumn("result", "jsonb")
		.addColumn("error", "text")
		.addColumn("trace_url", "text")
		.addColumn("turns", "integer")
		.addColumn("duration_ms", "integer")
		.addColumn("input_tokens", "integer")
		.addColumn("output_tokens", "integer")
		.addColumn("cost_usd", "numeric")
		.addColumn("queued_at", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("started_at", "timestamptz")
		.addColumn("finished_at", "timestamptz")
		.execute();

	await sql`create index runs_user_queued_idx on runs (user_id, queued_at desc)`.execute(db);
	await sql`create index runs_status_idx on runs (status)`.execute(db);
	await sql`create index runs_benchmark_queued_idx on runs (benchmark_id, queued_at desc)`.execute(db);
	await sql`create index runs_request_idx on runs (request_id)`.execute(db);

	await db.schema
		.createTable("audit_log")
		.addColumn("id", "uuid", (c) => c.primaryKey().defaultTo(uuidPk))
		.addColumn("at", "timestamptz", (c) => c.notNull().defaultTo(now))
		.addColumn("actor_user_id", "uuid", (c) => c.references("user.id"))
		.addColumn("action", "text", (c) => c.notNull())
		.addColumn("target_type", "text", (c) => c.notNull())
		.addColumn("target_id", "text")
		.addColumn("meta", "jsonb", (c) => c.notNull().defaultTo(sql`'{}'`))
		.execute();
	await db.schema.createIndex("audit_log_at_idx").on("audit_log").column("at").execute();
}
