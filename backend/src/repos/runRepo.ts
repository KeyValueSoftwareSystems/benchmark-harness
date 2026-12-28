import { type Insertable, sql } from "kysely";
import type { Database, RunStatus } from "../db/schema.ts";
import type { Db } from "../db/kysely.ts";

export const UNFINISHED: RunStatus[] = ["queued", "starting", "running"];

export interface RunFilter {
	userId?: string;
	benchmarkId?: string;
	modelId?: string;
	status?: RunStatus;
	/** Id of the last run of the previous page. */
	cursor?: string;
	limit: number;
}

export function createRunRepo(db: Db) {
	const detailed = () =>
		db
			.selectFrom("runs")
			.innerJoin("user", "user.id", "runs.user_id")
			.innerJoin("benchmarks", "benchmarks.id", "runs.benchmark_id")
			.innerJoin("challenges", "challenges.id", "runs.challenge_id")
			.selectAll("runs")
			// Named one by one: challenges.answer must never be selected here.
			.select([
				"user.name as userName",
				"benchmarks.name as benchmarkName",
				"benchmarks.title as benchmarkTitle",
				"challenges.key as challengeKey",
				"challenges.title as challengeTitle",
			]);

	return {
		findRequest(requestId: string) {
			return db.selectFrom("run_requests").selectAll().where("request_id", "=", requestId).executeTakeFirst();
		},
		findRequestById(id: string) {
			return db.selectFrom("run_requests").selectAll().where("id", "=", id).executeTakeFirst();
		},
		/** Undefined if the request id was taken, including by a concurrent call. */
		insertRequest(request: Insertable<Database["run_requests"]>, trx: Db = db) {
			return trx
				.insertInto("run_requests")
				.values(request)
				.onConflict((c) => c.column("request_id").doNothing())
				.returningAll()
				.executeTakeFirst();
		},
		insert(runs: Insertable<Database["runs"]>[], trx: Db = db) {
			return trx.insertInto("runs").values(runs).returning("id").execute();
		},
		ofRequest(runRequestId: string) {
			return detailed().where("runs.request_id", "=", runRequestId).orderBy("challenges.key").execute();
		},
		find(id: string) {
			return detailed().where("runs.id", "=", id).executeTakeFirst();
		},
		list({ userId, benchmarkId, modelId, status, cursor, limit }: RunFilter) {
			let query = detailed().orderBy("runs.queued_at", "desc").orderBy("runs.id", "desc").limit(limit);
			if (userId) query = query.where("runs.user_id", "=", userId);
			if (benchmarkId) query = query.where("runs.benchmark_id", "=", benchmarkId);
			if (modelId) query = query.where("runs.model_id", "=", modelId);
			if (status) query = query.where("runs.status", "=", status);
			// Compared inside Postgres: a JS Date would drop the microseconds and repeat or skip rows.
			if (cursor) query = query.where(sql<boolean>`(runs.queued_at, runs.id) < (select queued_at, id from runs where id = ${cursor})`);
			return query.execute();
		},
		/** Totals per model, benchmark version and challenge over finished runs; cancelled ones say nothing about a model. */
		totals(benchmarkIds: string[], modelId?: string) {
			let query = db
				.selectFrom("runs")
				.innerJoin("models", "models.id", "runs.model_id")
				.innerJoin("benchmarks", "benchmarks.id", "runs.benchmark_id")
				.innerJoin("challenges", "challenges.id", "runs.challenge_id")
				.select([
					"runs.model_id as modelId",
					"models.model_name as modelName",
					"runs.benchmark_id as benchmarkId",
					"benchmarks.name as benchmarkName",
					"benchmarks.title as benchmarkTitle",
					"benchmarks.commit_sha as commitSha",
					"challenges.key as challengeKey",
					"challenges.title as challengeTitle",
					sql<number>`count(*)::int`.as("runs"),
					sql<number>`count(*) filter (where runs.result->>'success' = 'true')::int`.as("passed"),
					// Runs that failed before reporting a cost or duration are left out of those averages.
					sql<number>`count(runs.cost_usd)::int`.as("costed"),
					sql<number>`coalesce(sum(runs.cost_usd), 0)::float8`.as("cost"),
					sql<number>`count(runs.duration_ms)::int`.as("timed"),
					sql<number>`coalesce(sum(runs.duration_ms), 0)::float8`.as("duration"),
				])
				.where("runs.status", "in", ["done", "error", "timeout"])
				.where("runs.benchmark_id", "in", benchmarkIds)
				.groupBy(["runs.model_id", "models.model_name", "runs.benchmark_id", "benchmarks.id", "challenges.id"])
				.orderBy("models.model_name")
				.orderBy("benchmarks.name")
				.orderBy("runs.benchmark_id")
				.orderBy("challenges.key");
			if (modelId) query = query.where("runs.model_id", "=", modelId);
			return query.execute();
		},
		/** Flags unfinished runs and ends those no worker has started. Returns the ids of both. */
		async cancel(ids: string[], trx: Db = db): Promise<{ affected: string[]; ended: string[] }> {
			const affected = await trx
				.updateTable("runs")
				.set({ cancel_requested: true })
				.where("id", "in", ids)
				.where("status", "in", UNFINISHED)
				.returning("id")
				.execute();
			const ended = await trx
				.updateTable("runs")
				.set({ status: "cancelled", finished_at: new Date() })
				.where("id", "in", ids)
				.where("status", "=", "queued")
				.returning("id")
				.execute();
			return { affected: affected.map((run) => run.id), ended: ended.map((run) => run.id) };
		},
	};
}
