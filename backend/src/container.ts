import { toNodeHandler } from "better-auth/node";
import { sql } from "kysely";
import type { AppDeps } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { createSessionResolver } from "./auth/session.ts";
import type { Config } from "./config.ts";
import { createDb } from "./db/kysely.ts";
import { createFakeRunner } from "./infra/fakeRunner.ts";
import { createGit } from "./infra/git.ts";
import { createQueue } from "./infra/queue.ts";
import { createRedis } from "./infra/redis.ts";
import { createRegistry } from "./infra/registry.ts";
import { createRepos } from "./repos/index.ts";
import { createRouters } from "./routers/index.ts";
import { createAuditService } from "./services/auditService.ts";
import { createServices } from "./services/index.ts";

export function createContainer(config: Config) {
	const db = createDb(config.DATABASE_URL);
	const redis = createRedis(config.REDIS_URL);
	const queue = createQueue(config.REDIS_URL);
	const repos = createRepos(db);
	const services = createServices({
		config,
		db,
		repos,
		redis,
		queue,
		runner: createFakeRunner(),
		git: createGit(config),
		registry: createRegistry(config),
		audit: createAuditService(repos),
	});
	const auth = createAuth(config, db);
	const app: AppDeps = {
		checks: {
			postgres: () => sql`select 1`.execute(db),
			redis: () => redis.ping(),
		},
		authHandler: toNodeHandler(auth),
		resolveSession: createSessionResolver(auth),
		routers: createRouters(services),
	};
	const close = async () => {
		await queue.close();
		redis.disconnect();
		await db.destroy();
	};
	return { app, db, services, close };
}
