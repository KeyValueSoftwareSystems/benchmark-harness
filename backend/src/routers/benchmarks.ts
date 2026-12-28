import { Router } from "express";
import type { Services } from "../services/index.ts";

export function createBenchmarksRouter(_services: Services): Router {
	const router = Router();
	return router;
}
