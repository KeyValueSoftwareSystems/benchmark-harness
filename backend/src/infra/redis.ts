import { Redis } from "ioredis";
import { log } from "../lib/log.ts";

export function createRedis(url: string): Redis {
	// Fail commands fast while Redis is down instead of queueing them.
	const redis = new Redis(url, { maxRetriesPerRequest: 1 });
	redis.on("error", (error) => log.warn("redis connection error", { error }));
	return redis;
}
