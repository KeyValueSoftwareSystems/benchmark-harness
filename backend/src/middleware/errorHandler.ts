import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { AppError } from "../lib/errors.ts";
import { log } from "../lib/log.ts";

export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
	if (res.headersSent) return next(error);
	const send = (status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });

	if (error instanceof AppError) return send(error.status, error.code, error.message);
	if (error instanceof ZodError) {
		return send(400, "invalid", error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
	}
	// express.json() failures; its message can echo the body, so it is not passed on.
	const status = (error as { status?: unknown }).status;
	if (typeof status === "number" && status >= 400 && status < 500) return send(status, "invalid", "Bad request body");

	const requestId = randomUUID();
	log.error("request failed", { requestId, method: req.method, path: req.path, error });
	return send(500, "internal", `Internal error (request ${requestId})`);
};
