import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createContainer } from "./container.ts";
import { migrate } from "./db/migrate.ts";
import { log } from "./lib/log.ts";
import { startLoadProcessor } from "./queue/loadProcessor.ts";
import { startRunProcessor } from "./queue/runProcessor.ts";

const config = loadConfig(process.env);
const container = createContainer(config);
await migrate(container.db);
const processors = [startLoadProcessor(config, container.services), startRunProcessor(config, container.services)];

const server = createApp(container.app).listen(config.PORT, (error) => {
	if (error) throw error;
	log.info("backend listening", { port: config.PORT });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		server.close(async () => {
			await Promise.all(processors.map((processor) => processor.close()));
			await container.close();
		});
		server.closeIdleConnections();
	});
}
