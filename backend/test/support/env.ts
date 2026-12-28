import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const file = new URL("../../../deploy/.env", import.meta.url);
// Only database and Redis settings are read: tests must never see the LiteLLM key.
const env = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};

export const postgresUrl =
	process.env.TEST_DATABASE_URL ??
	`postgres://harness:${env.POSTGRES_PASSWORD}@127.0.0.1:${env.POSTGRES_PORT ?? 5433}/harness`;
export const redisUrl = process.env.TEST_REDIS_URL ?? `redis://127.0.0.1:${env.REDIS_PORT ?? 6380}`;
