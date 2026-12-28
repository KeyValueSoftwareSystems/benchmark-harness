import { loadConfig } from "../config.ts";
import { createDb } from "./kysely.ts";
import { migrate } from "./migrate.ts";

const db = createDb(loadConfig(process.env).DATABASE_URL);
await migrate(db);
await db.destroy();
