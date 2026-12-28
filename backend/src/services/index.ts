import { createBenchmarkService } from "./benchmarkService.ts";
import type { ServiceDeps } from "./deps.ts";
import { createModelService } from "./modelService.ts";
import { createRunExecutor } from "./runExecutor.ts";
import { createRunService } from "./runService.ts";
import { createUserService } from "./userService.ts";

export function createServices(deps: ServiceDeps) {
	return {
		audit: deps.audit,
		benchmark: createBenchmarkService(deps),
		model: createModelService(deps),
		run: createRunService(deps),
		runExecutor: createRunExecutor(deps),
		user: createUserService(deps),
	};
}

export type Services = ReturnType<typeof createServices>;
