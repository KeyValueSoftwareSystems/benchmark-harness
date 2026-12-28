import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createContainer } from "./container.ts";
import { log } from "./lib/log.ts";

const config = loadConfig(process.env);
const container = createContainer(config);

const server = createApp(container.app).listen(config.PORT, (error) => {
	if (error) throw error;
	log.info("backend listening", { port: config.PORT });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		server.close(() => void container.close());
		server.closeIdleConnections();
	});
}
