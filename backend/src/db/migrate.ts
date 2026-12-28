import { Migrator } from "kysely/migration";
import type { Db } from "./kysely.ts";
import * as auth from "./migrations/0001_auth.ts";
import * as app from "./migrations/0002_app.ts";

const migrations = { "0001_auth": auth, "0002_app": app };

export async function migrate(db: Db): Promise<void> {
	const migrator = new Migrator({ db, provider: { getMigrations: async () => migrations } });
	const { error } = await migrator.migrateToLatest();
	if (error) throw error;
}
