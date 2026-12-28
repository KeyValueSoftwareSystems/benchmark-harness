import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { type ProxyRecord, proxyCallsKey, proxyKey } from "../contracts/proxy.ts";
import { settingsSnapshotSchema } from "../contracts/settings.ts";
import type { RunStatus } from "../db/schema.ts";
import { type Agent, agentResultSchema } from "../infra/runner.ts";
import { log } from "../lib/log.ts";
import { benchmarkSpecSchema } from "../lib/spec.ts";
import type { ServiceDeps } from "./deps.ts";

// Image pull and agent start do not count against the model's time.
const STARTUP_ALLOWANCE_SECONDS = 300;
const TTL_MARGIN_SECONDS = 60;
const MAX_ERROR_CHARS = 2000;

// Only what the worker reads, and lenient about the rest: rows may predate newer spec fields.
const specSchema = z.object(benchmarkSpecSchema.pick({ concurrency: true, timeoutSeconds: true, result: true }).shape);

const ACTIVE: RunStatus[] = ["starting", "running"];

export function createRunExecutor(
	{ config, repos, redis, runner }: ServiceDeps,
	{ pollMs = 2000 }: { pollMs?: number } = {},
) {
	const runs = repos.runState;

	async function end(runId: string, status: RunStatus, error?: string): Promise<void> {
		if (await runs.transition(runId, ACTIVE, { status, error, finished_at: new Date() })) {
			log.info("run finished", { runId, status });
		}
	}

	/** "full" leaves the run queued for the caller to retry. */
	async function execute(runId: string): Promise<"full" | void> {
		const run = await runs.load(runId);
		if (!run) return log.warn("run not found", { runId });
		// shortcut: a run left by a dead worker is failed, not resumed; add re-attach with the real runner.
		if (ACTIVE.includes(run.status)) return end(runId, "error", "the worker stopped during the run");
		if (run.status !== "queued") return;
		if (await runs.cancelRequested(runId)) {
			await runs.transition(runId, ["queued"], { status: "cancelled", finished_at: new Date() });
			return;
		}
		const claim = await runs.claim(runId, config.MAX_CONCURRENT_RUNS);
		if (claim !== "claimed") return claim === "full" ? claim : undefined;

		const proxyId = randomBytes(16).toString("base64url");
		let agent: Agent | undefined;
		try {
			const spec = specSchema.parse(run.spec);
			const model = settingsSnapshotSchema.parse(run.settings_snapshot);
			const record: ProxyRecord = {
				runId,
				modelName: model.modelName,
				apiType: model.apiType,
				maxCalls: config.PROXY_MAX_CALLS,
			};
			const ttl = spec.timeoutSeconds + STARTUP_ALLOWANCE_SECONDS + TTL_MARGIN_SECONDS;
			await redis.set(proxyKey(proxyId), JSON.stringify(record), "EX", ttl);
			agent = await runner.start({
				runId,
				challengeKey: run.challengeKey,
				context: run.context,
				image: run.image!,
				imageDigest: run.imageDigest!,
				spec: run.spec,
				gatewayUrl: config.GATEWAY_URL,
				proxyId,
				model,
			});
			if (await runs.cancelRequested(runId)) return await end(runId, "cancelled");

			await agent.prompt(run.prompt);
			const startedAt = new Date();
			if (!(await runs.transition(runId, ["starting"], { status: "running", started_at: startedAt }))) return;
			const deadline = startedAt.getTime() + spec.timeoutSeconds * 1000;

			for (;;) {
				if (await runs.cancelRequested(runId)) return await end(runId, "cancelled");
				const state = await agent.state();
				if (state.status === "error") throw new Error(state.error ?? "the agent failed");
				if (state.status === "done") break;
				if (Date.now() >= deadline) return await end(runId, "timeout");
				await sleep(pollMs);
			}

			const { submission, score, details, traceId, ...usage } = agentResultSchema.parse(await agent.result());
			const durationMs = Date.now() - startedAt.getTime();
			// The answer stays in this process: only a matching submission is stored.
			const success = spec.result.kind === "flag" ? run.answer !== null && submission?.trim() === run.answer.trim() : undefined;
			const stored = await runs.transition(runId, ["running"], {
				status: "done",
				result: { success, flag: success ? submission : undefined, score, details, ...usage, durationMs },
				trace_url:
					traceId && config.NETRA_TRACE_BASE_URL
						? `${config.NETRA_TRACE_BASE_URL.replace(/\/+$/, "")}/${encodeURIComponent(traceId)}`
						: null,
				turns: usage.turns,
				duration_ms: durationMs,
				input_tokens: usage.inputTokens,
				output_tokens: usage.outputTokens,
				cost_usd: usage.costUsd,
				finished_at: new Date(),
			});
			if (stored) log.info("run finished", { runId, status: "done" });
		} catch (error) {
			// Zod messages name fields, never values, so no submission or answer ends up here.
			const message = (error as Error).message.replaceAll(proxyId, "[redacted]").slice(0, MAX_ERROR_CHARS);
			log.warn("run failed", { runId, error: message });
			await end(runId, "error", message);
		} finally {
			await agent?.stop().catch((error) => log.warn("agent stop failed", { runId, error }));
			await redis.del(proxyKey(proxyId), proxyCallsKey(proxyId));
		}
	}

	/** One run queue per benchmark, limited by its newest version's concurrency. */
	async function queues(): Promise<{ name: string; concurrency: number }[]> {
		const benchmarks = await runs.latestBenchmarks();
		return benchmarks.flatMap(({ name, spec }) => {
			const parsed = specSchema.pick({ concurrency: true }).safeParse(spec);
			return parsed.success ? [{ name: name!, concurrency: parsed.data.concurrency }] : [];
		});
	}

	return { execute, queues };
}
