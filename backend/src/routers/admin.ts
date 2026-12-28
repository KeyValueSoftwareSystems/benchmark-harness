import { Router } from "express";
import { z } from "zod";
import { assertAdmin } from "../auth/session.ts";
import { sessionOf } from "../contracts/session.ts";
import type { Services } from "../services/index.ts";

const roleChange = z.strictObject({ role: z.enum(["user", "admin"]) });

export function createAdminRouter(services: Services): Router {
	const router = Router();
	router.use("/admin", (req, _res, next) => {
		assertAdmin(sessionOf(req));
		next();
	});
	router.get("/admin/users", async (_req, res) => {
		res.json({ items: await services.user.list(), nextCursor: null });
	});
	router.put("/admin/users/:id/role", async (req, res) => {
		const { role } = roleChange.parse(req.body);
		res.json(await services.user.setRole(sessionOf(req), z.uuid().parse(req.params.id), role));
	});
	router.get("/admin/audit", async (req, res) => {
		res.json(await services.audit.list(req.query));
	});
	router.get("/admin/benchmarks", async (_req, res) => {
		res.json({ items: await services.benchmark.listAll(), nextCursor: null });
	});
	return router;
}
