import { sql } from "kysely";
import type { AppDeps } from "./app.ts";
import type { Config } from "./config.ts";
import { createDb } from "./db/kysely.ts";
import { createRedis } from "./infra/redis.ts";

export function createContainer(config: Config) {
	const db = createDb(config.DATABASE_URL);
	const redis = createRedis(config.REDIS_URL);
	const app: AppDeps = {
		checks: {
			postgres: () => sql`select 1`.execute(db),
			redis: () => redis.ping(),
		},
	};
	const close = async () => {
		redis.disconnect();
		await db.destroy();
	};
	return { app, db, close };
}
