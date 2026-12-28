import { Router } from "express";
import { sessionOf } from "../contracts/session.ts";
import type { Services } from "../services/index.ts";

export function createRunsRouter({ run }: Services): Router {
	const router = Router();
	router.post("/runs", async (req, res) => {
		res.status(201).json(await run.start(req.body, sessionOf(req)));
	});
	router.get("/runs", async (req, res) => {
		res.json(await run.list(req.query, sessionOf(req)));
	});
	router.get("/compare", async (req, res) => {
		res.json(await run.compare(req.query));
	});
	router.get("/runs/:id", async (req, res) => {
		res.json(await run.get(req.params.id, sessionOf(req)));
	});
	router.post("/runs/:id/cancel", async (req, res) => {
		res.json(await run.cancel(req.params.id, sessionOf(req)));
	});
	router.post("/run-requests/:id/cancel", async (req, res) => {
		res.json(await run.cancelRequest(req.params.id, sessionOf(req)));
	});
	return router;
}
