import { describe, expect, it } from "vitest";
import { parseExtractCommonRulesJson, parseStyleDistillJson } from "./vfx-style-distill";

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

describe("parseExtractCommonRulesJson", () => {
	it("extracts shared rules into mergedGlobalPrompt and deduplicates individual presets", () => {
		const presets = [
			{ id: "p1", prompt: "1. 人像小窗\n2. 暖米白工业风" },
			{ id: "p2", prompt: "1. 人像小窗\n2. 极简苹果发布会" },
		];
		const raw = JSON.stringify({
			extractedTitles: ["人像小窗规范"],
			summary: "已提取人像小窗并精简两个风格",
			mergedGlobalPrompt: "1. 人像小窗规范：始终保持小窗形态",
			updatedPresets: [
				{ id: "p1", prompt: "1. 暖米白工业风" },
				{ id: "p2", prompt: "1. 极简苹果发布会" },
			],
		});
		const parsed = parseExtractCommonRulesJson(raw, "", presets);
		expect(parsed.extractedTitles).toEqual(["人像小窗规范"]);
		expect(parsed.mergedGlobalPrompt).toContain("人像小窗规范");
		expect(parsed.updatedPresets[0].prompt).toBe("1. 暖米白工业风");
		expect(parsed.updatedPresets[1].prompt).toBe("1. 极简苹果发布会");
	});
});
