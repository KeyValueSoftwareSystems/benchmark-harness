import { Router } from "express";
import type { Services } from "../services/index.ts";

export function createModelsRouter(_services: Services): Router {
	const router = Router();
	return router;
}
