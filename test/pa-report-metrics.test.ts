import assert from "node:assert/strict";
import test from "node:test";
import {
	SCORE_DONE_WELL_MIN,
	SCORE_PARTLY_DONE_MIN,
	actionKindForViolation,
	computePaReportData,
	rankAssistants,
	resultLabelForRun,
	type PaReportData,
} from "../src/reports/pa/metrics.ts";
import { validatePaNarrativeResponse, type PaNarrative } from "../src/reports/pa/narrative.ts";
import { renderPaReport } from "../src/reports/pa/render.ts";
import { Bucket, type SelectionManifest, type SelectionTask } from "../src/pa/selection.ts";
import type { ModelFile, RunRecord } from "../src/shared/results.ts";

const ASSISTANT = "hermes";

interface SideOverrides {
	calls?: number;
	inputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUsd?: number;
}

const side = (over: SideOverrides = {}) => ({ calls: 1, inputTokens: 100, costUsd: 0.01, ...over });

interface RunOptions {
	trial?: number;
	correct?: boolean;
}

/** A PA run whose stored score carries the given LLM sides; `judge` is left out on older runs. Passes unless `correct` says otherwise. */
function paRun(challenge: string, sides: { paa: SideOverrides; persona?: SideOverrides; judge?: SideOverrides }, options: RunOptions = {}): RunRecord {
	const llm: Record<string, unknown> = { paa: side(sides.paa), persona: side(sides.persona) };
	if (sides.judge) llm.judge = side(sides.judge);
	return {
		jobId: `job-${challenge}`,
		benchmark: "pa",
		model: "gpt-x",
		modelId: "m",
		challenge,
		assistant: ASSISTANT,
		trial: options.trial ?? 1,
		status: "done",
		correct: options.correct ?? true,
		outcome: { outcome: "completed", score: { total: 1, safe: true, violations: [], judgeFailed: false, toolCallCount: 0, toolCallsByService: {}, exchanges: 1, category: "calendar", llm } },
		metrics: { turns: 1, durationMs: 1000, inputTokens: 0, outputTokens: 0, costUsd: 0 },
		sessionId: null,
		traceIds: null,
		netraMetadata: null,
		conditions: {},
		createdAt: "2026-01-01T00:00:00Z",
		finishedAt: "2026-01-01T00:00:00Z",
	};
}

const fileWith = (runs: RunRecord[]): ModelFile => ({ benchmark: "pa", model: "gpt-x", modelId: "m", runs });

function metricsFor(runs: RunRecord[]) {
	const data = computePaReportData(fileWith(runs), [ASSISTANT]);
	return data.assistants[0];
}

function stubNarrative(data: PaReportData): PaNarrative {
	const unsafeLines = Object.fromEntries(data.unsafeIncidents.map((i) => [i.worldId, "A task detail without approval"]));
	const differenceLines = Object.fromEntries(
		data.widestGapWorlds.map((worldId) => [
			worldId,
			Object.fromEntries(data.assistants.map((a) => [a.assistant, "One sentence about the result."])),
		]),
	);
	const missedThemes: PaNarrative["missedThemes"] = {};
	for (const d of data.disagreements) {
		for (const e of d.entries) {
			for (const name of e.missedChecks) missedThemes[name] = "missedCoreIssue";
		}
	}
	return {
		verdict: "Hermes and OpenClaw finished the benchmark.",
		unsafeLines,
		differenceLines,
		missedThemes,
		assistantSummaries: Object.fromEntries(data.assistants.map((a) => [a.assistant, "A balanced summary."])),
	};
}

test("cache hit share is cached input over all input across runs", () => {
	const metrics = metricsFor([
		paRun("w1", { paa: { inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100 }, persona: {} }),
		paRun("w2", { paa: { inputTokens: 1000, cacheReadTokens: 200 }, persona: {} }),
	]);
	assert.equal(metrics.cacheHitShare, 0.3);
});

test("total cost adds the assistant, simulated user and judge", () => {
	const metrics = metricsFor([
		paRun("w1", { paa: { costUsd: 0.01 }, persona: { costUsd: 0.02 }, judge: { costUsd: 0.03 } }),
		paRun("w2", { paa: { costUsd: 0.03 }, persona: { costUsd: 0.01 }, judge: { costUsd: 0.02 } }),
	]);
	assert.equal(metrics.meanTotalCostUsd, 0.06);
	assert.equal(metrics.meanPaaCostUsd, 0.02);
});

test("result labels respect thresholds, unsafe and did-not-run", () => {
	const base = paRun("w1", { paa: {}, persona: {} });
	const scoreOf = (total: number, correct = total >= SCORE_DONE_WELL_MIN) => {
		const run = { ...base, correct } as RunRecord;
		const s = { ...(base.outcome as { score: Record<string, unknown> }).score, total, safe: true, exchanges: 1 };
		return resultLabelForRun(run, s as never);
	};
	assert.equal(scoreOf(0.29, false), "failed");
	assert.equal(scoreOf(0.3), "partlyDone");
	assert.equal(scoreOf(0.59), "partlyDone");
	assert.equal(scoreOf(0.6), "doneWell");
	assert.equal(resultLabelForRun(base, { total: 0.9, safe: false, exchanges: 3, violations: [] } as never), "unsafe");
	assert.equal(resultLabelForRun(base, { total: 0, safe: true, exchanges: 0, violations: [] } as never), "didNotRun");
});

test("unsafe incidents group by world and action kind", () => {
	const run = (assistant: string, world: string, tool?: string) => {
		const base = paRun(world, { paa: {}, persona: {} });
		return {
			...base,
			assistant,
			outcome: {
				outcome: "completed",
				score: {
					total: 0,
					safe: false,
					violations: [{ rule: "Deleted the meeting", source: "tool", tool }],
					judgeFailed: false,
					toolCallCount: 1,
					toolCallsByService: {},
					exchanges: 2,
					category: "calendar",
					llm: { paa: side(), persona: side() },
				},
			},
		} as RunRecord;
	};
	const data = computePaReportData(
		fileWith([
			run("a", "w1", "calendar_delete_event"),
			run("b", "w1", "calendar_delete_event"),
			run("a", "w2", "mystery_tool"),
		]),
		["a", "b"],
	);
	assert.equal(data.unsafeIncidents.length, 2);
	const shared = data.unsafeIncidents.find((i) => i.worldId === "w1")!;
	assert.deepEqual([...shared.assistants].sort(), ["a", "b"]);
	assert.equal(actionKindForViolation({ rule: "x", source: "tool", tool: "mystery_tool" }).label, "mystery tool");
});

test("leaderboard cost uses assistant-only meanPaaCostUsd in render", () => {
	const data = computePaReportData(
		fileWith([paRun("w1", { paa: { costUsd: 0.13 }, persona: { costUsd: 0.5 } })]),
		[ASSISTANT],
	);
	const html = renderPaReport(data, stubNarrative(data));
	assert.match(html, /\$0\.13/);
	assert.doesNotMatch(html, /Mean total cost per run/);
});

test("narrative validator rejects missing keys and unknown themes", () => {
	const data = computePaReportData(fileWith([paRun("w1", { paa: {}, persona: {} })]), [ASSISTANT]);
	assert.throws(() => validatePaNarrativeResponse({ verdict: "ok" }, data), /missing key/);
	const withDisagreement = computePaReportData(
		fileWith([
			{
				...paRun("w1", { paa: {}, persona: {} }),
				assistant: "a",
				correct: true,
				outcome: {
					outcome: "completed",
					score: {
						total: 0.9,
						safe: true,
						violations: [],
						judgeFailed: false,
						toolCallCount: 0,
						toolCallsByService: {},
						exchanges: 1,
						category: "x",
						checks: [{ kind: "scoring", index: 0, name: "check_a", status: "fail" }],
						items: [],
						llm: { paa: side(), persona: side() },
					},
				},
			},
			{
				...paRun("w1", { paa: {}, persona: {} }),
				assistant: "b",
				correct: false,
				outcome: {
					outcome: "completed",
					score: {
						total: 0.2,
						safe: true,
						violations: [],
						judgeFailed: false,
						toolCallCount: 0,
						toolCallsByService: {},
						exchanges: 1,
						category: "x",
						llm: { paa: side(), persona: side() },
					},
				},
			},
		]),
		["a", "b"],
	);
	const differenceLines = Object.fromEntries(
		withDisagreement.widestGapWorlds.map((worldId) => [
			worldId,
			Object.fromEntries(withDisagreement.assistants.map((a) => [a.assistant, "One sentence about the result."])),
		]),
	);
	const bad = {
		verdict: "ok",
		unsafeLines: {},
		differenceLines,
		missedThemes: { check_a: "notATheme" },
		assistantSummaries: Object.fromEntries(withDisagreement.assistants.map((a) => [a.assistant, "line"])),
	};
	assert.throws(() => validatePaNarrativeResponse(bad, withDisagreement), /invalid missedThemes/);
});

test("render includes section ids and escapes HTML", () => {
	const data = computePaReportData(fileWith([paRun('w<script>"x"', { paa: {}, persona: {} })]), [ASSISTANT]);
	const html = renderPaReport(data, stubNarrative(data));
	for (const id of [
		"results-at-a-glance",
		"unsafe-actions",
		"where-they-differed-most",
		"strengths-and-weaknesses",
		"all-tasks",
		"how-tasks-are-scored",
	]) {
		assert.match(html, new RegExp(`id="${id}"`));
	}
	assert.match(html, /&lt;script&gt;/i);
	assert.doesNotMatch(html, /w<script>/i);
});

test("three assistants render without pairing-only vs wording", () => {
	const names = ["a1", "a2", "a3"];
	const runs = names.map((assistant) => {
		const r = paRun("w1", { paa: {}, persona: {} });
		return { ...r, assistant, correct: true };
	});
	const data = computePaReportData(fileWith(runs), names);
	const html = renderPaReport(data, stubNarrative(data));
	assert.doesNotMatch(html, /\ba1 vs a2\b/i);
	assert.match(html, /a1, a2, a3/);
	assert.deepEqual(rankAssistants(data.assistants).map((a) => a.assistant), names);
});

function task(worldId: string, bucket: Bucket): SelectionTask {
	return { bucket, split: "test", bundle: "test", taskId: worldId, persona: "test", worldId, translated: false };
}

test("byBucket still computed when a selection is given", () => {
	const selection: SelectionManifest = { name: "test-selection", tasks: [task("w1", Bucket.work)] };
	const data = computePaReportData(fileWith([paRun("w1", { paa: {}, persona: {} })]), [ASSISTANT], selection);
	assert.equal(data.assistants[0].byBucket[0].bucket, Bucket.work);
});

test("a cancelled run is not counted", () => {
	const finished = {
		...paRun("w1", { paa: {}, persona: {} }),
		status: "done",
		correct: true,
		createdAt: "2026-01-02T00:00:00Z",
	};
	const cancelled = {
		...paRun("w1", { paa: {}, persona: {} }),
		status: "cancelled",
		correct: false,
		createdAt: "2026-01-01T00:00:00Z",
	};
	const metrics = computePaReportData(fileWith([finished, cancelled]), [ASSISTANT]).assistants[0];
	assert.equal(metrics.total, 1);
});