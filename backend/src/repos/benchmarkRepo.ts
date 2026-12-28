import { sql } from "kysely";
import type { BenchmarkSpec } from "../lib/spec.ts";
import type { Db } from "../db/kysely.ts";

export interface ReadyBenchmark {
	spec: BenchmarkSpec;
	imageDigest: string;
}

const summary = ["id", "name", "title", "description", "commit_sha", "status"] as const;

export function createBenchmarkRepo(db: Db) {
	return {
		findById(id: string, trx: Db = db) {
			return trx.selectFrom("benchmarks").selectAll().where("id", "=", id).executeTakeFirst();
		},
		/** Serialises registrations of one commit until the transaction ends. */
		async lock(gitUrl: string, commitSha: string, trx: Db): Promise<void> {
			await sql`select pg_advisory_xact_lock(hashtextextended(${`${gitUrl} ${commitSha}`}, 0))`.execute(trx);
		},
		/** A ready row wins over a loading one, which wins over a failed one. */
		findByCommit(gitUrl: string, commitSha: string, trx: Db = db) {
			return trx
				.selectFrom("benchmarks")
				.selectAll()
				.where("git_url", "=", gitUrl)
				.where("commit_sha", "=", commitSha)
				.orderBy(sql`array_position(array['ready', 'loading', 'failed'], status)`)
				.executeTakeFirst();
		},
		insertLoading(row: { git_url: string; ref: string; commit_sha: string; registered_by: string }, trx: Db = db) {
			return trx
				.insertInto("benchmarks")
				.values({ ...row, status: "loading" })
				.returningAll()
				.executeTakeFirstOrThrow();
		},
		retryFailed(id: string, trx: Db = db) {
			return trx
				.updateTable("benchmarks")
				.set({ status: "loading", load_error: null })
				.where("id", "=", id)
				.where("status", "=", "failed")
				.returningAll()
				.executeTakeFirstOrThrow();
		},
		/** False when the row is no longer loading. */
		async markReady(id: string, { spec, imageDigest }: ReadyBenchmark, trx: Db = db): Promise<boolean> {
			const result = await trx
				.updateTable("benchmarks")
				.set({
					status: "ready",
					name: spec.name,
					title: spec.title,
					description: spec.description,
					image: spec.image,
					image_digest: imageDigest,
					spec: JSON.stringify(spec),
				})
				.where("id", "=", id)
				.where("status", "=", "loading")
				.executeTakeFirst();
			return result.numUpdatedRows === 1n;
		},
		async markFailed(id: string, loadError: string): Promise<void> {
			await db
				.updateTable("benchmarks")
				.set({ status: "failed", load_error: loadError })
				.where("id", "=", id)
				.where("status", "=", "loading")
				.execute();
		},
		/** Every version in any state, newest first. */
		listAll() {
			return db
				.selectFrom("benchmarks")
				.select([...summary, "git_url as gitUrl", "ref", "load_error as error", "created_at as createdAt"])
				.orderBy("created_at", "desc")
				.execute();
		},
		/** The newest ready version of each name. */
		listCurrent() {
			return db
				.selectFrom("benchmarks")
				.select(summary)
				.select((eb) =>
					eb
						.selectFrom("challenges")
						.select(sql<number>`count(*)::int`.as("n"))
						.whereRef("challenges.benchmark_id", "=", "benchmarks.id")
						.$asScalar()
						.$notNull()
						.as("challengeCount"),
				)
				.distinctOn("name")
				.where("status", "=", "ready")
				.orderBy("name")
				.orderBy("created_at", "desc")
				.execute();
		},
	};
}
