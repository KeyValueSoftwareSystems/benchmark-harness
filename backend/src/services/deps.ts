import type { Config } from "../config.ts";
import type { Db } from "../db/kysely.ts";
import type { Git } from "../infra/git.ts";
import type { JobQueue } from "../infra/queue.ts";
import type { Registry } from "../infra/registry.ts";
import type { Runner } from "../infra/runner.ts";
import type { Repos } from "../repos/index.ts";
import type { AuditService } from "./auditService.ts";
import type { Redis } from "ioredis";

export interface ServiceDeps {
	config: Config;
	/** For `db.transaction()` only; queries belong in repos. */
	db: Db;
	repos: Repos;
	redis: Redis;
	queue: JobQueue;
	runner: Runner;
	git: Git;
	registry: Registry;
	audit: AuditService;
}
