import type { ChallengeSpec } from "../lib/spec.ts";
import type { Db } from "../db/kysely.ts";

export function createChallengeRepo(db: Db) {
	return {
		async insertMany(benchmarkId: string, challenges: ChallengeSpec[], trx: Db = db): Promise<void> {
			await trx
				.insertInto("challenges")
				.values(
					challenges.map(({ context, ...challenge }) => ({
						...challenge,
						benchmark_id: benchmarkId,
						context: context === null ? null : JSON.stringify(context),
					})),
				)
				.execute();
		},
		// Columns are listed so that answer and context can never reach a response.
		listPublic(benchmarkId: string) {
			return db
				.selectFrom("challenges")
				.select(["id", "key", "title", "prompt", "tags"])
				.where("benchmark_id", "=", benchmarkId)
				.orderBy("key")
				.execute();
		},
		findByKeys(benchmarkId: string, keys: string[]) {
			return db
				.selectFrom("challenges")
				.select(["id", "key"])
				.where("benchmark_id", "=", benchmarkId)
				.where("key", "in", keys)
				.execute();
		},
	};
}
