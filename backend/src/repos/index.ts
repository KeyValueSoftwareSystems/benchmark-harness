import type { Db } from "../db/kysely.ts";
import { createAuditRepo } from "./auditRepo.ts";
import { createBenchmarkRepo } from "./benchmarkRepo.ts";
import { createChallengeRepo } from "./challengeRepo.ts";
import { createModelRepo } from "./modelRepo.ts";
import { createRunRepo } from "./runRepo.ts";
import { createRunStateRepo } from "./runStateRepo.ts";
import { createUserRepo } from "./userRepo.ts";

export function createRepos(db: Db) {
	return {
		audit: createAuditRepo(db),
		benchmark: createBenchmarkRepo(db),
		challenge: createChallengeRepo(db),
		model: createModelRepo(db),
		run: createRunRepo(db),
		runState: createRunStateRepo(db),
		user: createUserRepo(db),
	};
}

export type Repos = ReturnType<typeof createRepos>;
