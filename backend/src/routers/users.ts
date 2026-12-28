import { Router } from "express";
import { sessionOf } from "../contracts/session.ts";
import type { Services } from "../services/index.ts";

export function createUsersRouter(services: Services): Router {
	const router = Router();
	router.get("/me", async (req, res) => {
		res.json(await services.user.me(sessionOf(req)));
	});
	return router;
}
