import { type Request, Router } from "express";
import { sessionOf } from "../contracts/session.ts";
import { forbidden } from "../lib/errors.ts";
import type { Services } from "../services/index.ts";

function adminId(req: Request): string {
	const session = sessionOf(req);
	if (session.role !== "admin") throw forbidden();
	return session.userId;
}

export function createBenchmarksRouter({ benchmark }: Services): Router {
	const router = Router();
	router.get("/benchmarks", async (_req, res) => {
		res.json({ items: await benchmark.list(), nextCursor: null });
	});
	router.post("/benchmarks", async (req, res) => {
		const row = await benchmark.register(req.body, adminId(req));
		res.status(row.status === "loading" ? 202 : 200).json(row);
	});
	router.get("/benchmarks/:id", async (req, res) => {
		res.json(await benchmark.get(req.params.id));
	});
	router.get("/benchmarks/:id/status", async (req, res) => {
		adminId(req);
		res.json(await benchmark.status(req.params.id));
	});
	return router;
}
