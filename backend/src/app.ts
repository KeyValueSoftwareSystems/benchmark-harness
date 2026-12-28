import express, { type Express, type RequestHandler, type Router } from "express";
import swaggerUi from "swagger-ui-express";
import { requireSession, type SessionResolver } from "./contracts/session.ts";
import { notFound } from "./lib/errors.ts";
import { errorHandler } from "./middleware/errorHandler.ts";
import { openapi } from "./openapi.ts";
import { createHealthRouter, type ReadyChecks } from "./routers/health.ts";

export interface AppDeps {
	checks: ReadyChecks;
	authHandler?: RequestHandler;
	resolveSession?: SessionResolver;
	routers?: Router[];
}

export function createApp({ checks, authHandler, resolveSession = async () => null, routers = [] }: AppDeps): Express {
	const app = express();
	app.disable("x-powered-by");
	app.use(createHealthRouter(checks));
	app.use("/docs", swaggerUi.serve, swaggerUi.setup(openapi));
	// better-auth reads the raw body, so it must come before express.json().
	if (authHandler) app.all("/api/auth/*splat", authHandler);
	app.use(express.json({ limit: "1mb" }));
	app.use("/api", requireSession(resolveSession), ...routers);
	app.use(() => {
		throw notFound("Route");
	});
	app.use(errorHandler);
	return app;
}
