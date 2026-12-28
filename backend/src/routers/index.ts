import type { Router } from "express";
import type { Services } from "../services/index.ts";
import { createAdminRouter } from "./admin.ts";
import { createBenchmarksRouter } from "./benchmarks.ts";
import { createModelsRouter } from "./models.ts";
import { createRunsRouter } from "./runs.ts";
import { createUsersRouter } from "./users.ts";

/** All are mounted at /api behind requireSession; each declares its full paths. */
export function createRouters(services: Services): Router[] {
	return [
		createUsersRouter(services),
		createModelsRouter(services),
		createAdminRouter(services),
		createBenchmarksRouter(services),
		createRunsRouter(services),
	];
}
