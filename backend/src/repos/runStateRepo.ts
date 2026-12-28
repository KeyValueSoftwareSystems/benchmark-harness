import type { Updateable } from "kysely";
import type { Database, RunStatus } from "../db/schema.ts";
import type { Db } from "../db/kysely.ts";

/** The worker's side of `runs`: what it needs to execute one, and guarded transitions. */
export function createRunStateRepo(db: Db) {
	return {
		load(runId: string) {
			return db
				.selectFrom("runs")
				.innerJoin("challenges", "challenges.id", "runs.challenge_id")
				.innerJoin("benchmarks", "benchmarks.id", "runs.benchmark_id")
				.select([
					"runs.status",
					"runs.settings_snapshot",
					"challenges.key as challengeKey",
					"challenges.prompt",
					"challenges.context",
					"challenges.answer",
					"benchmarks.image",
					"benchmarks.image_digest as imageDigest",
					"benchmarks.spec",
				])
				.where("runs.id", "=", runId)
				.executeTakeFirst();
		},

		/** False when the run was no longer in an expected state. */
		async transition(runId: string, from: RunStatus[], changes: Updateable<Database["runs"]>): Promise<boolean> {
			const updated = await db
				.updateTable("runs")
				.set(changes)
				.where("id", "=", runId)
				.where("status", "in", from)
				.executeTakeFirst();
			return updated.numUpdatedRows > 0n;
		},

		async cancelRequested(runId: string): Promise<boolean> {
			const run = await db.selectFrom("runs").select("cancel_requested").where("id", "=", runId).executeTakeFirst();
			return run?.cancel_requested ?? true;
		},

		/** The newest ready version of each benchmark name. */
		latestBenchmarks() {
			return db
				.selectFrom("benchmarks")
				.distinctOn("name")
				.select(["name", "spec"])
				.where("status", "=", "ready")
				.orderBy("name")
				.orderBy("created_at", "desc")
				.execute();
		},
	};
}
