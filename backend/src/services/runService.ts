import { z } from "zod";
import type { Session } from "../contracts/session.ts";
import { settingsSnapshotSchema } from "../contracts/settings.ts";
import { conflict, forbidden, invalid, notFound } from "../lib/errors.ts";
import { log } from "../lib/log.ts";
import { slug } from "../lib/spec.ts";
import type { ServiceDeps } from "./deps.ts";

const startSchema = z.strictObject({
	modelId: z.uuid(),
	benchmarkId: z.uuid(),
	challengeKeys: z
		.array(slug)
		.min(1)
		.max(500)
		.refine((keys) => new Set(keys).size === keys.length, "duplicate challenge key"),
	requestId: z.string().min(8).max(200),
});

const listSchema = z.object({
	scope: z.enum(["mine", "all"]).default("mine"),
	benchmarkId: z.uuid().optional(),
	modelId: z.uuid().optional(),
	status: z.enum(["queued", "starting", "running", "done", "error", "cancelled", "timeout"]).optional(),
	cursor: z.uuid().optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
});

const compareSchema = z.object({
	// Express gives a string for one value and an array for a repeated one.
	benchmarkId: z.preprocess((value) => (typeof value === "string" ? [value] : value), z.array(z.uuid()).min(1).max(50)),
	modelId: z.uuid().optional(),
});

interface Totals {
	runs: number;
	passed: number;
	costed: number;
	cost: number;
	timed: number;
	duration: number;
}

const rates = (rows: Totals[]) => {
	const sum = (field: keyof Totals) => rows.reduce((total, row) => total + row[field], 0);
	const average = (total: keyof Totals, count: keyof Totals) => (sum(count) === 0 ? null : sum(total) / sum(count));
	return {
		runCount: sum("runs"),
		passRate: average("passed", "runs"),
		avgCostUsd: average("cost", "costed"),
		avgDurationMs: average("duration", "timed"),
	};
};

export function createRunService({ db, repos, queue, audit }: ServiceDeps) {
	type Run = NonNullable<Awaited<ReturnType<typeof repos.run.find>>>;
	type Request = NonNullable<Awaited<ReturnType<typeof repos.run.findRequest>>>;

	const owns = (session: Session, userId: string) => session.role === "admin" || session.userId === userId;

	/** What every signed-in user may see: no flag, error or trace. */
	const summary = (run: Run) => {
		const result = run.result as { success?: boolean; score?: unknown } | null;
		return {
			id: run.id,
			user: { id: run.user_id, name: run.userName },
			model: { id: run.model_id, name: run.model_name_snapshot },
			benchmark: { id: run.benchmark_id, name: run.benchmarkName, title: run.benchmarkTitle },
			challenge: { key: run.challengeKey, title: run.challengeTitle },
			status: run.status,
			success: result?.success ?? null,
			score: result?.score ?? null,
			queuedAt: run.queued_at,
			startedAt: run.started_at,
			durationMs: run.duration_ms,
		};
	};

	const find = async (id: string) => {
		const run = await repos.run.find(z.uuid().parse(id));
		if (!run) throw notFound("Run");
		return run;
	};

	/** Safe to repeat: the queue keys jobs by run id. */
	async function answer(request: Request, session: Session) {
		if (request.user_id !== session.userId) throw conflict("requestId is already in use");
		const runs = await repos.run.ofRequest(request.id);
		for (const run of runs) {
			if (run.status === "queued") await queue.enqueueRun(run.benchmarkName!, run.id);
		}
		return { id: request.id, runIds: runs.map((run) => run.id) };
	}

	async function cancel(runs: { id: string; benchmarkName: string | null }[], actorUserId: string, targetType: string, targetId: string) {
		const { affected, ended } = await db.transaction().execute(async (trx) => {
			const result = await repos.run.cancel(
				runs.map((run) => run.id),
				trx,
			);
			if (result.affected.length > 0) {
				await audit.record({ actorUserId, action: "run.cancel", targetType, targetId, meta: { runIds: result.affected } }, trx);
			}
			return result;
		});
		// Tidying only: a worker that takes the job anyway finds the run is no longer queued.
		for (const run of runs.filter((run) => ended.includes(run.id))) {
			await queue
				.removeRun(run.benchmarkName!, run.id)
				.catch((error) => log.warn("could not remove a cancelled job", { runId: run.id, error }));
		}
		return affected;
	}

	return {
		async start(input: unknown, session: Session) {
			const { modelId, benchmarkId, challengeKeys, requestId } = startSchema.parse(input);
			const repeated = await repos.run.findRequest(requestId);
			if (repeated) return answer(repeated, session);

			const benchmark = await repos.benchmark.findById(benchmarkId);
			if (benchmark?.status !== "ready") throw notFound("Benchmark");
			const challenges = await repos.challenge.findByKeys(benchmarkId, challengeKeys);
			const unknown = challengeKeys.filter((key) => !challenges.some((challenge) => challenge.key === key));
			if (unknown.length > 0) throw invalid(`unknown challenges: ${unknown.join(", ")}`);

			const created = await db.transaction().execute(async (trx) => {
				const model = await repos.model.lock(modelId, trx);
				if (!model) throw notFound("Model");
				if (model.archived) throw invalid("the model is archived");
				const request = await repos.run.insertRequest(
					{ user_id: session.userId, model_id: modelId, benchmark_id: benchmarkId, challenge_keys: challengeKeys, request_id: requestId },
					trx,
				);
				if (!request) return undefined;
				const settings = settingsSnapshotSchema.parse(model);
				await repos.run.insert(
					challenges.map((challenge) => ({
						request_id: request.id,
						user_id: session.userId,
						model_id: modelId,
						model_name_snapshot: model.modelName,
						settings_snapshot: JSON.stringify(settings),
						benchmark_id: benchmarkId,
						challenge_id: challenge.id,
					})),
					trx,
				);
				await audit.record(
					{ actorUserId: session.userId, action: "run.start", targetType: "run_request", targetId: request.id, meta: { modelId, benchmarkId, challengeKeys } },
					trx,
				);
				return request;
			});
			// Undefined means a concurrent call with the same id got there first.
			return answer(created ?? (await repos.run.findRequest(requestId))!, session);
		},

		async list(query: unknown, session: Session) {
			const { scope, limit, ...filter } = listSchema.parse(query);
			const rows = await repos.run.list({ ...filter, userId: scope === "mine" ? session.userId : undefined, limit: limit + 1 });
			const items = rows.slice(0, limit);
			return { items: items.map(summary), nextCursor: rows.length > limit ? items.at(-1)!.id : null };
		},

		async compare(query: unknown) {
			const { benchmarkId, modelId } = compareSchema.parse(query);
			const rows = await repos.run.totals(benchmarkId, modelId);
			const groups = new Map<string, typeof rows>();
			for (const row of rows) {
				const key = `${row.modelId} ${row.benchmarkId}`;
				groups.set(key, [...(groups.get(key) ?? []), row]);
			}
			return {
				items: [...groups.values()].map((group) => {
					const first = group[0]!;
					return {
						model: { id: first.modelId, name: first.modelName },
						benchmark: { id: first.benchmarkId, name: first.benchmarkName, title: first.benchmarkTitle, commitSha: first.commitSha },
						...rates(group),
						challenges: group.map((row) => ({ key: row.challengeKey, title: row.challengeTitle, ...rates([row]) })),
					};
				}),
			};
		},

		async get(id: string, session: Session) {
			const run = await find(id);
			if (!owns(session, run.user_id)) return summary(run);
			return {
				...summary(run),
				runRequestId: run.request_id,
				cancelRequested: run.cancel_requested,
				result: run.result,
				error: run.error,
				traceUrl: run.trace_url,
				turns: run.turns,
				inputTokens: run.input_tokens,
				outputTokens: run.output_tokens,
				costUsd: run.cost_usd === null ? null : Number(run.cost_usd),
				finishedAt: run.finished_at,
			};
		},

		async cancel(id: string, session: Session) {
			const run = await find(id);
			if (!owns(session, run.user_id)) throw forbidden();
			const affected = await cancel([run], session.userId, "run", run.id);
			if (affected.length === 0) throw conflict("the run has already finished");
			return summary(await find(id));
		},

		async cancelRequest(id: string, session: Session) {
			const request = await repos.run.findRequestById(z.uuid().parse(id));
			if (!request) throw notFound("Run request");
			if (!owns(session, request.user_id)) throw forbidden();
			return { runIds: await cancel(await repos.run.ofRequest(request.id), session.userId, "run_request", request.id) };
		},
	};
}
