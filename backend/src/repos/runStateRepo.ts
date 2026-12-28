import { sql, type Updateable } from "kysely";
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

		/** queued → starting, unless `cap` runs are already active. */
		claim(runId: string, cap: number): Promise<"claimed" | "full" | "gone"> {
			return db.transaction().execute(async (trx) => {
				// Workers count and claim one at a time, or two could take the last slot.
				await sql`select pg_advisory_xact_lock(hashtextextended('run-cap', 0))`.execute(trx);
				const { active } = await trx
					.selectFrom("runs")
					.select((eb) => eb.fn.countAll<string>().as("active"))
					.where("status", "in", ["starting", "running"])
					.executeTakeFirstOrThrow();
				if (Number(active) >= cap) return "full";
				const updated = await trx
					.updateTable("runs")
					.set({ status: "starting" })
					.where("id", "=", runId)
					.where("status", "=", "queued")
					.executeTakeFirst();
				return updated.numUpdatedRows > 0n ? "claimed" : "gone";
			});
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
