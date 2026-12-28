import { Router } from "express";
import { log } from "../lib/log.ts";

export type ReadyChecks = Record<string, () => Promise<unknown>>;

function withTimeout(check: Promise<unknown>, ms: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out")), ms);
		check.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

export function createHealthRouter(checks: ReadyChecks, timeoutMs = 2000): Router {
	const router = Router();
	router.get("/healthz", (_req, res) => {
		res.json({ status: "ok" });
	});
	router.get("/readyz", async (_req, res) => {
		const results = await Promise.all(
			Object.entries(checks).map(([name, check]) =>
				withTimeout(check(), timeoutMs).then(
					() => true,
					(error: unknown) => {
						log.warn("not ready", { check: name, error });
						return false;
					},
				),
			),
		);
		const ready = results.every(Boolean);
		res.status(ready ? 200 : 503).json({ status: ready ? "ok" : "unavailable" });
	});
	return router;
}
