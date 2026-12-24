import { describe, expect, it } from "vitest";
import {
	composeVfxPrompt,
	DEFAULT_VFX_STYLE_PRESETS,
	serializeLiveRulesToPrompt,
	splitPromptToLiveRules,
} from "./vfxStylePresets";

describe("composeVfxPrompt", () => {
	const techPreset = DEFAULT_VFX_STYLE_PRESETS[0];

	it("runs pure freeform when no preset and empty user input", () => {
		const res = composeVfxPrompt(null, "");
		expect(res.freeformMode).toBe(true);
		expect(res.prompt).toContain("特效包装");
	});

	it("runs freeform with user's exact description when no preset is selected", () => {
		const res = composeVfxPrompt(null, "开头加一个 3D 翻页效果");
		expect(res.freeformMode).toBe(true);
		expect(res.prompt).toBe("开头加一个 3D 翻页效果");
		expect(res.displayMessage).toBe("开头加一个 3D 翻页效果");
	});

	it("runs directly with the preset prompt when preset is selected and user input is empty", () => {
		const res = composeVfxPrompt(techPreset, "   ");
		expect(res.freeformMode).toBe(false);
		expect(res.prompt).toContain(techPreset.name);
		expect(res.prompt).toContain(techPreset.prompt);
		expect(res.displayMessage).toContain(techPreset.name);
	});

	it("combines preset prompt and user description when both are provided", () => {
		const res = composeVfxPrompt(techPreset, "片尾加上关注引导卡片");
		expect(res.freeformMode).toBe(false);
		expect(res.prompt).toContain(techPreset.prompt);
		expect(res.prompt).toContain("片尾加上关注引导卡片");
		expect(res.displayMessage).toContain(techPreset.name);
		expect(res.displayMessage).toContain("片尾加上关注引导卡片");
	});
});

describe("splitPromptToLiveRules & serializeLiveRulesToPrompt", () => {
	it("splits numbered preset prompts while skipping leading header lines", () => {
		const diorama = DEFAULT_VFX_STYLE_PRESETS.find((p) => p.id === "te-isometric-diorama");
		expect(diorama).toBeDefined();
		const dioramaRules = splitPromptToLiveRules(diorama!.prompt);
		expect(dioramaRules.length).toBe(8);
		expect(dioramaRules[0].text).toContain("核心美学");
		expect(dioramaRules[7].text).toContain("视觉禁忌");

		const tech = DEFAULT_VFX_STYLE_PRESETS.find((p) => p.id === "tech-tutorial-ui");
		expect(tech).toBeDefined();
		const rules = splitPromptToLiveRules(tech!.prompt);
		expect(rules.length).toBe(4);
		expect(rules[0].status).toBe("existing");
		expect(rules[0].text.startsWith("真人原画面")).toBe(true);
	});

	it("serializes surviving rules and omits removed rules", () => {
		const prompt = serializeLiveRulesToPrompt([
			{ id: "rule-1", text: "保持真人全屏主角", status: "existing" },
			{ id: "rule-2", text: "使用发光边框", status: "removed" },
			{ id: "rule-3", text: "标题字号清晰醒目", status: "added" },
		]);
		expect(prompt).toBe("1. 保持真人全屏主角\n2. 标题字号清晰醒目");
	});
});
