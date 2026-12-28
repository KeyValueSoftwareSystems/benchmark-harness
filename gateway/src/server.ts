import { Redis } from "ioredis";
import { createGateway } from "./app.ts";
import { loadConfig } from "./config.ts";
import { log } from "./log.ts";
import { assertNotMetadata } from "./upstream.ts";

const config = loadConfig(process.env);
await assertNotMetadata(config.LITELLM_BASE_URL);
// Fail requests fast while Redis is down instead of queueing them.
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1 });
redis.on("error", (error) => log.warn("redis connection error", { error }));

const server = createGateway({ config, redis }).listen(config.PORT, () => {
	log.info("gateway listening", { port: config.PORT });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		server.close(() => redis.disconnect());
		server.closeIdleConnections();
	});
}
