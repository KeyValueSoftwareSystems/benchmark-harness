import express, { type Express } from "express";
import { notFound } from "./lib/errors.ts";
import { errorHandler } from "./middleware/errorHandler.ts";
import { createHealthRouter, type ReadyChecks } from "./routers/health.ts";

export interface AppDeps {
	checks: ReadyChecks;
}

export function createApp(deps: AppDeps): Express {
	const app = express();
	app.disable("x-powered-by");
	app.use(createHealthRouter(deps.checks));
	app.use(express.json({ limit: "1mb" }));
	app.use(() => {
		throw notFound("Route");
	});
	app.use(errorHandler);
	return app;
}
