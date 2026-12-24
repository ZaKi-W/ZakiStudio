import { describe, expect, it } from "vitest";
import { parseLiveRuleEvalJson, parseStyleDistillJson } from "./vfx-style-distill";

describe("parseStyleDistillJson", () => {
	it("parses fenced JSON with additions, conflicts, ignored notes, and merged prompt", () => {
		const raw = [
			"下面是提炼结果：",
			"```json",
			JSON.stringify({
				additions: [
					{
						id: "add-1",
						title: "标题加大字号",
						rule: "主标题字号保持醒目易读，避免过小难以辨认。",
						reason: "用户多次反馈标题字太小",
					},
				],
				conflicts: [
					{
						id: "conf-1",
						title: "禁用发光边框",
						existingRule: "使用毛玻璃卡片搭配柔和发光边框",
						newRule: "不要发光边框，保持纯平无框",
						resolution: "卡片采用无边框纯平克制样式，禁用任何外发光效果。",
						reason: "原预设要求柔和发光边框，与用户最新偏好冲突",
					},
				],
				ignoredSummary: ["过滤了第5秒的错别字修正（仅针对单条视频）", "过滤了口语语气词"],
				suggestedMergedPrompt: "合并后的完整风格提示词",
			}),
			"```",
		].join("\n");

		const parsed = parseStyleDistillJson(raw, "fallback");
		expect(parsed.additions).toHaveLength(1);
		expect(parsed.additions[0].title).toBe("标题加大字号");
		expect(parsed.conflicts).toHaveLength(1);
		expect(parsed.conflicts[0].existingRule).toContain("发光边框");
		expect(parsed.conflicts[0].resolution).toContain("纯平");
		expect(parsed.ignoredSummary).toHaveLength(2);
		expect(parsed.suggestedMergedPrompt).toBe("合并后的完整风格提示词");
	});

	it("falls back to existing prompt when suggestedMergedPrompt is omitted", () => {
		const parsed = parseStyleDistillJson(
			JSON.stringify({ additions: [], conflicts: [], ignoredSummary: ["废话"] }),
			"原预设内容",
		);
		expect(parsed.additions).toEqual([]);
		expect(parsed.conflicts).toEqual([]);
		expect(parsed.suggestedMergedPrompt).toBe("原预设内容");
	});
});

describe("parseLiveRuleEvalJson", () => {
	const baseRules = [
		{ id: "rule-1", text: "使用柔和发光边框的毛玻璃卡片", status: "existing" as const },
		{ id: "rule-2", text: "保持 80% 画面呼吸感", status: "existing" as const },
	];

	it("parses added rules and same-group conflict numbers", () => {
		const raw = [
			"```json",
			JSON.stringify({
				changed: true,
				note: "新增一条规则，并与已有边框规则冲突",
				rules: [
					{
						id: "rule-1",
						text: "使用柔和发光边框的毛玻璃卡片",
						status: "existing",
						conflictGroup: 1,
						reason: "与新规则冲突",
					},
					{ id: "rule-2", text: "保持 80% 画面呼吸感", status: "existing" },
					{
						id: "rule-3",
						text: "禁止任何外发光边框，卡片保持纯平极简",
						status: "added",
						conflictGroup: 1,
						reason: "用户明确要求去掉发光边框",
					},
				],
			}),
			"```",
		].join("\n");

		const res = parseLiveRuleEvalJson(raw, baseRules);
		expect(res.changed).toBe(true);
		expect(res.rules).toHaveLength(3);
		expect(res.rules[0].conflictGroup).toBe(1);
		expect(res.rules[2].conflictGroup).toBe(1);
		expect(res.rules[2].status).toBe("added");
		expect(res.note).toContain("冲突");
	});

	it("returns fallback rules unchanged when model outputs no-op JSON", () => {
		const res = parseLiveRuleEvalJson(
			JSON.stringify({ changed: false, note: "仅针对本条视频的一次性微调，未写入风格规则" }),
			baseRules,
		);
		expect(res.changed).toBe(false);
		expect(res.rules).toEqual(baseRules);
		expect(res.note).toContain("一次性微调");
	});
});
