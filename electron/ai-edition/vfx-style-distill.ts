// AI Style Distillation & Conflict Detection for VFX Style Debug Mode.
//
// Given a style preset's existing prompt and a list of raw user adjustment
// messages from a debugging session, extracts ONLY durable, reusable aesthetic
// rules (filtering out filler talk and one-off video-specific edits) and
// detects any logical conflicts against the existing preset prompt for human
// approval before saving.

import { runAntigravityTextCompletion } from "./antigravity-cli";
import { runCodexTextCompletion } from "./codex-agent";
import type { VfxEngineId } from "./vfx-packaging-service";

export interface VfxStyleDistillAddition {
	id: string;
	title: string;
	rule: string;
	reason: string;
}

export interface VfxStyleDistillConflict {
	id: string;
	title: string;
	existingRule: string;
	newRule: string;
	resolution: string;
	reason: string;
}

export interface VfxStyleDistillResult {
	success: boolean;
	additions: VfxStyleDistillAddition[];
	conflicts: VfxStyleDistillConflict[];
	ignoredSummary: string[];
	suggestedMergedPrompt: string;
	error?: string;
}

const DISTILL_SYSTEM_PROMPT = [
	"You are a precision Prompt Engineer & Creative Director for ZakiStudio's VFX Style Debug Mode.",
	"The user selected a video style preset, generated a packaged video, and then gave conversational follow-up feedback to refine it.",
	"",
	"Your job is to analyze the user's raw feedback against the EXISTING style preset prompt and return STRICT JSON ONLY (no extra prose outside JSON):",
	"1. **Filter noise ruthlessly**: Discard filler words, emotional venting, hesitation, and one-off edits tied only to a specific timestamp/word of this single video (e.g. 'fix typo at 5s', 'change title text to Claude Code'). Summarize what you ignored briefly in `ignoredSummary`.",
	"2. **Extract durable reusable style rules (`additions`)**: Only keep generalizable aesthetic, typography, layout, framing, color, motion, or taboo rules that will improve FUTURE videos using this style.",
	"3. **Detect logical conflicts (`conflicts`)**: Compare every extracted preference against the EXISTING style preset prompt. Whenever a new preference contradicts, overrides, or narrows an existing rule (e.g. existing says 'frosted glowing borders', user says 'no borders or glow at all'), put it in `conflicts` (NOT in `additions`) with the exact existing rule, the new preference, and a clean rewritten replacement rule in `resolution`.",
	"4. **Synthesize `suggestedMergedPrompt`**: Write a clean, concise, well-structured Chinese prompt merging the existing preset with ALL additions and conflict resolutions applied.",
	"",
	"Output EXACT JSON matching this schema:",
	"{",
	'  "additions": [',
	'    { "id": "add-1", "title": "简短标题(4-10字)", "rule": "可直接写入预设的精炼规则句子", "reason": "从哪句用户反馈提炼而来" }',
	"  ],",
	'  "conflicts": [',
	'    { "id": "conf-1", "title": "冲突主题(4-10字)", "existingRule": "原预设中的冲突规则原文", "newRule": "用户在调试中提出的新偏好", "resolution": "建议替换成的合并后规则", "reason": "为什么撞逻辑" }',
	"  ],",
	'  "ignoredSummary": ["已过滤的一次性修改或口语废话简述"],',
	'  "suggestedMergedPrompt": "合并全部新规则与冲突解决后的完整风格提示词"',
	"}",
	"",
	"Rules:",
	"- Respond in Simplified Chinese.",
	"- If there are no valid reusable additions or conflicts, return empty arrays `[]`.",
	"- Output valid JSON only.",
].join("\n");

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asStr(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * Extracts and validates structured distillation JSON from raw model output
 * (tolerant of markdown ```json fences and surrounding commentary).
 */
export function parseStyleDistillJson(
	raw: string,
	fallbackMergedPrompt: string,
): Omit<VfxStyleDistillResult, "success" | "error"> {
	let candidate = raw.trim();
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate);
	if (fenced?.[1]) {
		candidate = fenced[1].trim();
	} else {
		const firstBrace = candidate.indexOf("{");
		const lastBrace = candidate.lastIndexOf("}");
		if (firstBrace >= 0 && lastBrace > firstBrace) {
			candidate = candidate.slice(firstBrace, lastBrace + 1);
		}
	}

	const parsed = JSON.parse(candidate) as unknown;
	const obj = asRecord(parsed);
	if (!obj) {
		throw new Error("AI 返回的提炼结果不是有效的 JSON 对象。");
	}

	const rawAdditions = Array.isArray(obj.additions) ? obj.additions : [];
	const additions: VfxStyleDistillAddition[] = rawAdditions
		.map((item, idx) => {
			const rec = asRecord(item);
			if (!rec) return null;
			const rule = asStr(rec.rule);
			if (!rule) return null;
			return {
				id: asStr(rec.id) || `add-${idx + 1}`,
				title: asStr(rec.title) || `新增规则 ${idx + 1}`,
				rule,
				reason: asStr(rec.reason),
			};
		})
		.filter((x): x is VfxStyleDistillAddition => x !== null);

	const rawConflicts = Array.isArray(obj.conflicts) ? obj.conflicts : [];
	const conflicts: VfxStyleDistillConflict[] = rawConflicts
		.map((item, idx) => {
			const rec = asRecord(item);
			if (!rec) return null;
			const existingRule = asStr(rec.existingRule);
			const newRule = asStr(rec.newRule);
			const resolution = asStr(rec.resolution) || newRule;
			if (!existingRule && !newRule) return null;
			return {
				id: asStr(rec.id) || `conf-${idx + 1}`,
				title: asStr(rec.title) || `规则冲突 ${idx + 1}`,
				existingRule,
				newRule,
				resolution,
				reason: asStr(rec.reason),
			};
		})
		.filter((x): x is VfxStyleDistillConflict => x !== null);

	const rawIgnored = Array.isArray(obj.ignoredSummary) ? obj.ignoredSummary : [];
	const ignoredSummary = rawIgnored.map(asStr).filter(Boolean);

	const suggestedMergedPrompt = asStr(obj.suggestedMergedPrompt) || fallbackMergedPrompt;

	return {
		additions,
		conflicts,
		ignoredSummary,
		suggestedMergedPrompt,
	};
}

export async function distillVfxStyleFeedback(args: {
	presetName: string;
	existingPrompt: string;
	feedbackMessages: string[];
	engine: VfxEngineId;
	model?: string;
	executablePath?: string;
}): Promise<VfxStyleDistillResult> {
	const cleanedFeedback = args.feedbackMessages.map((m) => m.trim()).filter(Boolean);
	if (cleanedFeedback.length === 0) {
		return {
			success: true,
			additions: [],
			conflicts: [],
			ignoredSummary: [],
			suggestedMergedPrompt: args.existingPrompt,
		};
	}

	const userPrompt = [
		`## 当前风格名称：${args.presetName}`,
		"",
		"## 现有风格预设提示词：",
		args.existingPrompt.trim() || "（当前预设提示词为空）",
		"",
		"## 调试过程中用户的原始调整记录（按时间顺序）：",
		...cleanedFeedback.map((msg, idx) => `${idx + 1}. ${msg}`),
		"",
		"请过滤废话和单条视频一次性修改，提炼出长期可复用的风格规则，并严格检测与现有预设冲突的条目，输出 JSON。",
	].join("\n");

	try {
		const raw =
			args.engine === "codex-cli"
				? await runCodexTextCompletion({
						systemPrompt: DISTILL_SYSTEM_PROMPT,
						userPrompt,
						model: args.model || undefined,
						reasoningEffort: "low",
						binaryPath: args.executablePath,
					})
				: await runAntigravityTextCompletion({
						systemPrompt: DISTILL_SYSTEM_PROMPT,
						userPrompt,
						model: args.model || undefined,
						reasoningEffort: "low",
						executablePath: args.executablePath,
						timeoutMs: 90_000,
					});

		const parsed = parseStyleDistillJson(raw, args.existingPrompt);
		return {
			success: true,
			...parsed,
		};
	} catch (error) {
		return {
			success: false,
			additions: [],
			conflicts: [],
			ignoredSummary: [],
			suggestedMergedPrompt: args.existingPrompt,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export interface VfxLiveRuleItem {
	id: string;
	text: string;
	status: "existing" | "added" | "removed";
	conflictGroup?: number;
	reason?: string;
}

export interface VfxLiveRuleEvalResult {
	success: boolean;
	changed: boolean;
	rules: VfxLiveRuleItem[];
	note?: string;
	error?: string;
}

const LIVE_RULE_EVAL_SYSTEM_PROMPT = [
	"You maintain a live, real-time Style Rules list during a ZakiStudio VFX Style Debug session.",
	"You receive:",
	"1. The CURRENT list of rules in the debug panel (each with `id`, `text`, `status`: 'existing' | 'added' | 'removed', optional `conflictGroup`).",
	"2. The LATEST user adjustment message just sent while editing the video.",
	"",
	"Your job — return STRICT JSON ONLY:",
	"1. **Ignore noise & one-off edits**: If the user's message is filler talk, or ONLY edits a specific timestamp/word of this single video (e.g. 'change 5s title to Claude', 'make the intro 1s shorter here'), return `changed: false` and keep `rules` unchanged.",
	'2. **Insert durable new preferences**: If the user states a reusable aesthetic, typography, layout, color, framing, motion, or taboo preference, add a concise Chinese rule with `status: "added"` and a short `reason`.',
	"3. **Handle removals & reversals**:",
	'   - If the user rejects/reverses an EXISTING rule (`status: "existing"`), mark that rule `status: "removed"` (do NOT delete existing rules silently so the user can see what is marked for removal).',
	'   - If the user reverses or contradicts a temporary rule they just added earlier in this debug session (`status: "added"`), either DROP that earlier temporary rule or replace it cleanly so the panel reflects their latest intent!',
	"4. **Same-color conflict grouping (`conflictGroup`)**:",
	"   - Whenever two or more non-removed rules in the resulting list contradict each other (e.g. an `existing` rule says 'use frosted borders' and an `added` rule says 'no borders at all'), keep BOTH visible in the list and assign them the EXACT SAME positive integer `conflictGroup` (1 for the first conflict pair/group, 2 for the second, etc.).",
	"   - Clear `conflictGroup` from any rule that no longer conflicts.",
	"",
	"Output EXACT JSON:",
	"{",
	'  "changed": true,',
	'  "note": "一句话说明本轮规则变化或为何忽略",',
	'  "rules": [',
	'    { "id": "rule-1", "text": "规则内容", "status": "existing", "conflictGroup": 1 },',
	'    { "id": "add-1", "text": "新规则内容", "status": "added", "conflictGroup": 1, "reason": "来自本轮反馈" }',
	"  ]",
	"}",
].join("\n");

export function parseLiveRuleEvalJson(
	raw: string,
	fallbackRules: VfxLiveRuleItem[],
): Omit<VfxLiveRuleEvalResult, "success" | "error"> {
	let candidate = raw.trim();
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate);
	if (fenced?.[1]) {
		candidate = fenced[1].trim();
	} else {
		const firstBrace = candidate.indexOf("{");
		const lastBrace = candidate.lastIndexOf("}");
		if (firstBrace >= 0 && lastBrace > firstBrace) {
			candidate = candidate.slice(firstBrace, lastBrace + 1);
		}
	}

	const parsed = JSON.parse(candidate) as unknown;
	const obj = asRecord(parsed);
	if (!obj) {
		throw new Error("Invalid live rule evaluation JSON");
	}

	const changed = Boolean(obj.changed);
	const note = asStr(obj.note) || undefined;
	if (!changed || !Array.isArray(obj.rules)) {
		return { changed: false, rules: fallbackRules, note };
	}

	const nextRules: VfxLiveRuleItem[] = [];
	const seenIds = new Set<string>();
	for (let i = 0; i < obj.rules.length; i += 1) {
		const rec = asRecord(obj.rules[i]);
		if (!rec) continue;
		const text = asStr(rec.text);
		if (!text) continue;
		let id = asStr(rec.id) || `rule-${Date.now().toString(36)}-${i + 1}`;
		if (seenIds.has(id)) id = `${id}-${i + 1}`;
		seenIds.add(id);

		const rawStatus = asStr(rec.status);
		const status: VfxLiveRuleItem["status"] =
			rawStatus === "added" || rawStatus === "removed" ? rawStatus : "existing";
		const groupNum =
			typeof rec.conflictGroup === "number" &&
			Number.isInteger(rec.conflictGroup) &&
			rec.conflictGroup > 0
				? rec.conflictGroup
				: undefined;
		const reason = asStr(rec.reason) || undefined;
		nextRules.push({
			id,
			text,
			status,
			...(groupNum ? { conflictGroup: groupNum } : {}),
			...(reason ? { reason } : {}),
		});
	}

	return {
		changed: true,
		rules: nextRules,
		note,
	};
}

export async function evaluateLiveStyleRules(args: {
	presetName: string;
	currentRules: VfxLiveRuleItem[];
	latestUserMessage: string;
	engine: VfxEngineId;
	model?: string;
	executablePath?: string;
}): Promise<VfxLiveRuleEvalResult> {
	const msg = args.latestUserMessage.trim();
	if (!msg) {
		return { success: true, changed: false, rules: args.currentRules };
	}

	const userPrompt = [
		`## 当前调试风格：${args.presetName || "未命名风格"}`,
		"",
		"## 当前规则面板状态（JSON）：",
		JSON.stringify(args.currentRules, null, 2),
		"",
		"## 用户刚刚发出的最新调整指令：",
		msg,
		"",
		"请评估是否需要增删规则、撤销先前被推翻的临时规则，并标注同组冲突（conflictGroup），只输出 JSON。",
	].join("\n");

	try {
		const raw =
			args.engine === "codex-cli"
				? await runCodexTextCompletion({
						systemPrompt: LIVE_RULE_EVAL_SYSTEM_PROMPT,
						userPrompt,
						model: args.model || undefined,
						reasoningEffort: "low",
						binaryPath: args.executablePath,
					})
				: await runAntigravityTextCompletion({
						systemPrompt: LIVE_RULE_EVAL_SYSTEM_PROMPT,
						userPrompt,
						model: args.model || undefined,
						reasoningEffort: "low",
						executablePath: args.executablePath,
						timeoutMs: 60_000,
					});

		const parsed = parseLiveRuleEvalJson(raw, args.currentRules);
		return {
			success: true,
			...parsed,
		};
	} catch (error) {
		return {
			success: false,
			changed: false,
			rules: args.currentRules,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
