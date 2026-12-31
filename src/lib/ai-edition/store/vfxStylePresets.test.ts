import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	collectVfxStyleFeedback,
	composeVfxPrompt,
	DEFAULT_VFX_GLOBAL_RULES,
	DEFAULT_VFX_STYLE_PRESETS,
	loadVfxGlobalRules,
	loadVfxStylePresets,
	saveVfxGlobalRules,
	saveVfxStylePresets,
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

	it("prepends global common rules before style-specific rules", () => {
		const res = composeVfxPrompt(techPreset, "开头节奏快一点", "所有品牌必须使用真实官方 Logo");
		expect(res.freeformMode).toBe(false);
		expect(res.prompt).toContain("全局公共规则");
		expect(res.prompt).toContain("所有品牌必须使用真实官方 Logo");
		expect(res.prompt.indexOf("所有品牌必须使用真实官方 Logo")).toBeLessThan(
			res.prompt.indexOf(techPreset.prompt),
		);
	});

	it("resolves conflicting creative directions without weakening the runtime contract", () => {
		const { prompt } = composeVfxPrompt(techPreset, "保留原片背景", "背景统一用浅绿色");
		expect(prompt).toContain("本条视频的明确要求、全局公共规则、风格预设");
		expect(prompt).toContain("始终遵守宿主的技术约定");
		expect(prompt).toMatch(/【本条视频额外具体要求】\n保留原片背景$/);
	});

	it("keeps global preferences active without requiring a style", () => {
		const result = composeVfxPrompt(null, "", DEFAULT_VFX_GLOBAL_RULES.prompt);
		expect(result.freeformMode).toBe(false);
		expect(result.prompt).toContain(DEFAULT_VFX_GLOBAL_RULES.prompt);
		expect(result.prompt).not.toContain("【当前风格");
	});
});

describe("collectVfxStyleFeedback", () => {
	it("sends only the current conversation by default, including when it is empty", () => {
		expect(collectVfxStyleFeedback([" 先讲变化 ", "  "], ["不应发送"])).toEqual(["先讲变化"]);
		expect(collectVfxStyleFeedback([], ["不应发送"])).toEqual([]);
	});

	it("includes recent history only on explicit request and keeps current feedback last", () => {
		const prior = Array.from({ length: 22 }, (_, index) => `历史 ${index}`);
		const current = Array.from({ length: 25 }, (_, index) => `当前 ${index}`);
		expect(collectVfxStyleFeedback(current, prior, true)).toEqual([
			...prior.slice(-10),
			...current.slice(-10),
		]);
		expect(collectVfxStyleFeedback([], prior, true)).toEqual(prior.slice(-20));
		expect(collectVfxStyleFeedback(current, ["历史"], true)).toEqual([
			"历史",
			...current.slice(-19),
		]);
		expect(collectVfxStyleFeedback(["字".repeat(1300)])[0]).toHaveLength(1200);
	});
});

describe("persisted VFX style migration", () => {
	const originalKnowledge = {
		id: "knowledge-cards",
		name: "知识口播可视化",
		summary: "自动提炼要点列表、关键词高亮弹出与结构化信息卡片",
		builtIn: true,
		prompt: [
			"针对知识口播内容进行清晰高级的信息可视化包装：",
			"1. 结合 transcript.json 提炼核心论点、步骤与关键词，在对应口播节点呈现结构化要点列表、数字指标或极简毛玻璃信息卡片。",
			"2. 严格识别人物站位与安全区，所有图形靠边整齐排列，绝不遮挡人物面部与底部字幕。",
			"3. 同一画面最多只保留 1 个视觉焦点，重点词配合轻巧的弹出高亮与克制入场动效。",
		].join("\n"),
	};
	const originalGlobal = [
		"1. 人像小窗规范：真人出镜始终保持克制的画中画小窗形态，绝不放大至全屏或喧宾夺主。常规状态以紧凑小窗（约占画面宽度 12%–18%）置于角落，并严丝合缝裁切掉原片自带黑边；可根据口播与视觉节奏做适度缩放（最大不超过画面宽度 28%）、顺滑位移或阶段性隐退消失，全程避让核心视觉元素与底部字幕。",
		"2. 真实事物高还原规范：凡是口播中提及现实世界真实存在的品牌、软件、平台、硬件或具体物体，严禁用基础几何体（素色方块/圆球）、粗糙手绘简笔画或“纯色色块+英文单词胶囊”来敷衍指代。必须以高还原度的真实形象呈现——品牌与软件优先拉取官方矢量 Logo（如通过终端获取 Simple Icons 等真实 SVG）或还原标志性真实界面结构（顶栏、工具区、真实信息密度与交互态）；若实在无法获取真实官方图形，宁可用精致的纯文字字标，严禁手画虚构假图标冒充。",
	].join("\n");

	beforeEach(() => {
		// These fixtures exercise updates to previously seeded styles, independent of new additions.
		const data = new Map<string, string>([
			[
				"zakistudio.vfx.seededBuiltInIds.v1",
				JSON.stringify(DEFAULT_VFX_STYLE_PRESETS.map((p) => p.id)),
			],
		]);
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) => data.set(key, value),
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("upgrades untouched built-ins in place without reintroducing deleted presets", () => {
		const custom = { ...originalKnowledge, id: "custom", builtIn: false };
		saveVfxStylePresets([custom, originalKnowledge]);
		const updated = loadVfxStylePresets();
		const knowledge = DEFAULT_VFX_STYLE_PRESETS.find((p) => p.id === originalKnowledge.id);
		expect(updated).toEqual([custom, knowledge]);
		expect(updated[1].prompt).toContain("先后依赖");
		expect(updated[1].prompt).not.toContain("极简毛玻璃信息卡片");
		expect(JSON.parse(localStorage.getItem("zakistudio.vfx.stylePresets.v1") ?? "[]")).toEqual(
			updated,
		);
		expect(loadVfxStylePresets()).toEqual(updated);
	});

	it.each([
		{ name: "我的知识风格" },
		{ summary: "我的简介" },
		{ prompt: `${originalKnowledge.prompt}\n4. 保留我的个人规则` },
		{ builtIn: false },
		{ id: "other-id" },
	])("leaves a customized style intact when %o differs", (patch) => {
		const custom = { ...originalKnowledge, ...patch };
		saveVfxStylePresets([custom]);
		expect(loadVfxStylePresets()).toEqual([custom]);
	});

	it("remembers a deliberately empty collection", () => {
		saveVfxStylePresets([]);
		expect(loadVfxStylePresets()).toEqual([]);
	});

	it("does not rewrite unrelated records while upgrading a neighboring default", () => {
		const key = "zakistudio.vfx.stylePresets.v1";
		const custom = { ...originalKnowledge, id: "custom", builtIn: false, extra: "keep" };
		const unknown = { revision: 3, id: "different-format" };
		localStorage.setItem(key, JSON.stringify([custom, unknown, originalKnowledge]));
		loadVfxStylePresets();
		expect(JSON.parse(localStorage.getItem(key) ?? "[]").slice(0, 2)).toEqual([custom, unknown]);
	});

	it("upgrades only the original public rules while preserving the disabled toggle", () => {
		saveVfxGlobalRules({ enabled: false, prompt: originalGlobal });
		expect(loadVfxGlobalRules()).toEqual({ ...DEFAULT_VFX_GLOBAL_RULES, enabled: false });
		const custom = { enabled: true, prompt: `${originalGlobal}\n3. 用冷色调` };
		saveVfxGlobalRules(custom);
		expect(loadVfxGlobalRules()).toEqual(custom);
	});
});
