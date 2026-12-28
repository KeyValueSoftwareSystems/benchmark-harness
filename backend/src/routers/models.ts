import { Router } from "express";
import { z } from "zod";
import { apiTypes } from "../contracts/proxy.ts";
import { sessionOf } from "../contracts/session.ts";
import type { Services } from "../services/index.ts";

const name = z.string().trim().min(1).max(200);
const price = z.number().nonnegative();
const tokens = z.int32().positive();

const newModel = z.strictObject({
	modelName: name,
	displayName: name.optional(),
	apiType: z.enum(apiTypes),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
	pricing: z.strictObject({ input: price, output: price, cacheRead: price, cacheWrite: price }),
	contextWindow: tokens,
	maxOutputTokens: tokens,
});

export function createModelsRouter(services: Services): Router {
	const router = Router();
	router.get("/models", async (req, res) => {
		// The catalog is small, so it is always one page.
		res.json({ items: await services.model.list(req.query.archived === "1"), nextCursor: null });
	});
	router.post("/models", async (req, res) => {
		const body = newModel.parse(req.body);
		const model = await services.model.create(sessionOf(req), {
			model_name: body.modelName,
			display_name: body.displayName ?? null,
			api_type: body.apiType,
			thinking_level: body.thinkingLevel ?? null,
			pricing: body.pricing,
			context_window: body.contextWindow,
			max_output_tokens: body.maxOutputTokens,
		});
		res.status(201).json(model);
	});
	router.delete("/models/:id", async (req, res) => {
		await services.model.remove(sessionOf(req), z.uuid().parse(req.params.id));
		res.status(204).end();
	});
	return router;
}
