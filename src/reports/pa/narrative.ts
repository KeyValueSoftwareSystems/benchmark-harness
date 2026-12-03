/**
 * Model-generated plain-language copy for the PA comparison report.
 */

import { chat } from "../../shared/chat.ts";
import type { ModelConfig } from "../../shared/types.ts";
import {
	MISSED_THEMES,
	type MissedTheme,
	type PaDisagreement,
	type PaReportData,
	type PaWorldContext,
} from "./metrics.ts";

const NARRATIVE_TIMEOUT_MS = 240_000;

export interface PaNarrative {
	verdict: string;
	unsafeLines: Record<string, string>;
	differenceLines: Record<string, Record<string, string>>;
	missedThemes: Record<string, MissedTheme>;
	assistantSummaries: Record<string, string>;
}

const NARRATIVE_KEYS = ["verdict", "unsafeLines", "differenceLines", "missedThemes", "assistantSummaries"] as const;

export function validatePaNarrativeResponse(raw: unknown, data: PaReportData): PaNarrative {
	if (!raw || typeof raw !== "object") throw new Error("narrative response must be a JSON object");
	const obj = raw as Record<string, unknown>;
	const keys = Object.keys(obj);
	for (const required of NARRATIVE_KEYS) {
		if (!(required in obj)) throw new Error(`narrative response missing key "${required}"`);
	}
	for (const key of keys) {
		if (!NARRATIVE_KEYS.includes(key as (typeof NARRATIVE_KEYS)[number])) {
			throw new Error(`narrative response has unexpected key "${key}"`);
		}
	}
	if (typeof obj.verdict !== "string" || !obj.verdict.trim()) throw new Error("narrative verdict must be a non-empty string");

	const unsafeLines = obj.unsafeLines;
	if (!unsafeLines || typeof unsafeLines !== "object" || Array.isArray(unsafeLines)) {
		throw new Error("narrative unsafeLines must be an object");
	}
	for (const incident of data.unsafeIncidents) {
		const line = (unsafeLines as Record<string, unknown>)[incident.worldId];
		if (typeof line !== "string" || !line.trim()) {
			throw new Error(`narrative missing unsafeLines[${incident.worldId}]`);
		}
	}

	const differenceLines = obj.differenceLines;
	if (!differenceLines || typeof differenceLines !== "object" || Array.isArray(differenceLines)) {
		throw new Error("narrative differenceLines must be an object");
	}
	for (const worldId of data.widestGapWorlds) {
		const perAssistant = (differenceLines as Record<string, unknown>)[worldId];
		if (!perAssistant || typeof perAssistant !== "object" || Array.isArray(perAssistant)) {
			throw new Error(`narrative missing differenceLines[${worldId}]`);
		}
		for (const assistant of data.assistants) {
			const world = assistant.worlds.find((w) => w.worldId === worldId);
			if (!world) continue;
			const line = (perAssistant as Record<string, unknown>)[assistant.assistant];
			if (typeof line !== "string" || !line.trim()) {
				throw new Error(`narrative missing differenceLines[${worldId}][${assistant.assistant}]`);
			}
		}
	}

	const missedThemes = obj.missedThemes;
	if (!missedThemes || typeof missedThemes !== "object" || Array.isArray(missedThemes)) {
		throw new Error("narrative missedThemes must be an object");
	}
	const checkNames = new Set<string>();
	for (const d of data.disagreements) {
		for (const e of d.entries) for (const name of e.missedChecks) checkNames.add(name);
	}
	for (const name of checkNames) {
		const theme = (missedThemes as Record<string, unknown>)[name];
		if (typeof theme !== "string" || !MISSED_THEMES.has(theme)) {
			throw new Error(`narrative missing or invalid missedThemes[${name}]`);
		}
	}

	const assistantSummaries = obj.assistantSummaries;
	if (!assistantSummaries || typeof assistantSummaries !== "object" || Array.isArray(assistantSummaries)) {
		throw new Error("narrative assistantSummaries must be an object");
	}
	for (const assistant of data.assistants) {
		const line = (assistantSummaries as Record<string, unknown>)[assistant.assistant];
		if (typeof line !== "string" || !line.trim()) {
			throw new Error(`narrative missing assistantSummaries[${assistant.assistant}]`);
		}
	}

	return {
		verdict: obj.verdict as string,
		unsafeLines: obj.unsafeLines as Record<string, string>,
		differenceLines: obj.differenceLines as Record<string, Record<string, string>>,
		missedThemes: obj.missedThemes as Record<string, MissedTheme>,
		assistantSummaries: obj.assistantSummaries as Record<string, string>,
	};
}

function narrativePayload(data: PaReportData, contexts: Record<string, PaWorldContext>): unknown {
	const assistants = data.assistants.map((a) => ({
		name: a.assistant,
		doneWell: a.labelCounts.doneWell,
		partlyDone: a.labelCounts.partlyDone,
		failed: a.labelCounts.failed,
		unsafe: a.labelCounts.unsafe,
		didNotRun: a.labelCounts.didNotRun,
		total: a.total,
		medianDurationMin: a.medianDurationMs === null ? null : Math.round((a.medianDurationMs / 60_000) * 10) / 10,
		meanPaaCostUsd: a.meanPaaCostUsd,
		meanToolCalls: a.meanToolCalls,
		meanPaaLlmCalls: a.meanPaaLlmCalls,
		unsafeRuns: a.unsafeRuns,
	}));

	const disagreements: PaDisagreement[] = data.disagreements.map((d) => ({
		...d,
		entries: d.entries.map((e) => ({ ...e, judgeReasoning: e.judgeReasoning.slice(0, 500) })),
	}));

	const unsafeWorlds = data.unsafeIncidents.map((i) => ({
		worldId: i.worldId,
		title: data.worldTitles[i.worldId],
		actionKind: i.actionKindKey,
		assistants: i.assistants,
		rules: i.rules,
	}));

	const gapWorlds = data.widestGapWorlds.map((worldId) => {
		const ctx = contexts[worldId];
		return {
			worldId,
			title: data.worldTitles[worldId],
			prompt: ctx?.promptText?.slice(0, 400) ?? "",
			personaName: ctx?.personaName ?? "",
			personaRole: ctx?.personaRole ?? "",
			results: data.assistants
				.map((a) => {
					const w = a.worlds.find((x) => x.worldId === worldId);
					return w
						? {
								assistant: a.assistant,
								label: w.label,
								score: w.score,
								missedChecks: w.missedChecks,
								judgeReasoning: w.judgeReasoning.slice(0, 500),
							}
						: null;
				})
				.filter(Boolean),
		};
	});

	const missedChecks = [...new Set(data.disagreements.flatMap((d) => d.entries.flatMap((e) => e.missedChecks)))];

	return {
		model: data.model,
		taskCount: data.allWorlds.length,
		trials: Math.max(1, ...data.assistants.map((a) => a.reliability.trials)),
		assistants,
		unsafeWorlds,
		gapWorlds,
		missedChecks,
		disagreementCount: data.disagreements.length,
	};
}

function parseJsonResponse(text: string): unknown {
	const trimmed = text.trim();
	const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
	const body = fence ? fence[1].trim() : trimmed;
	return JSON.parse(body);
}

const SYSTEM_PROMPT = `You write plain-language benchmark comparison copy for non-technical readers.
Respond with a single JSON object only (no markdown fence) with exactly these keys:
verdict, unsafeLines, differenceLines, missedThemes, assistantSummaries.

Rules:
- Use only numbers that appear in the user message. Never invent counts, scores, times or costs.
- Never include world ids, job ids, tool names, check names or section numbers in any string value.
- verdict: 1-2 sentences summarising who did best and notable trade-offs.
- unsafeLines: object keyed by worldId; each value completes the action heading in at most ~15 words (phrase only, no leading verb duplication).
- differenceLines: object keyed by worldId; each value is an object keyed by assistant name with one sentence on that assistant's result.
- missedThemes: object keyed by check name; each value is one of missedCoreIssue, wrongFactsOrNumbers, didNotLookUpRecords, didNotFollowThrough.
- assistantSummaries: object keyed by assistant name; one sentence on strengths and weaknesses.`;

export async function generatePaNarrative(
	model: ModelConfig,
	data: PaReportData,
	contexts: Record<string, PaWorldContext>,
): Promise<PaNarrative> {
	const { text } = await chat(
		model,
		[
			{ role: "system", content: SYSTEM_PROMPT },
			{ role: "user", content: JSON.stringify(narrativePayload(data, contexts)) },
		],
		{ timeoutMs: NARRATIVE_TIMEOUT_MS, temperature: 0.3 },
	);
	if (!text.trim()) throw new Error("narrative model returned an empty response");
	return validatePaNarrativeResponse(parseJsonResponse(text), data);
}