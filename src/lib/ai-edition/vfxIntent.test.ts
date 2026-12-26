import { describe, expect, it } from "vitest";
import { extractVfxFeedback, resolveVfxIntent } from "./vfxIntent";

describe("VFX editing scope", () => {
	const existing = { hasScene: true, hasHistory: true, instruction: "重新制作" };
	it.each([
		["重新制作", "remake"],
		["请把这个视频推倒重来", "remake"],
		["从零开始，完全重新设计", "remake"],
		["redo the entire video", "remake"],
		["", "remake"],
		["开头12秒重新设计", "redesign"],
		["重新制作片尾", "redesign"],
		["把这个视频开头重新制作", "redesign"],
		["再来一版", "remake"],
		["这条视频重新设计", "remake"],
		["这段动画太丑了", "redesign"],
		["Redo the intro", "redesign"],
		["整体太单调，丰富一些", "refine"],
		["全片节奏优化一下", "refine"],
		["这个效果太差了", "refine"],
		["不要像 PPT 一样翻页", "refine"],
		["把这个字改成红色", "patch"],
		["不要重做全片，只把第一个字调小", "patch"],
		["别重新制作，只换个颜色", "patch"],
		["don't redo, only change the font", "patch"],
		["在 2:34 去掉这个图标", "patch"],
	])("%s → %s", (instruction, intent) => {
		expect(resolveVfxIntent({ ...existing, instruction })).toBe(intent);
	});
	it("respects new footage, annotations and adaptation", () => {
		expect(resolveVfxIntent({ ...existing, hasScene: false })).toBe("create");
		expect(resolveVfxIntent({ ...existing, newConversation: true })).toBe("create");
		expect(resolveVfxIntent({ ...existing, hasHistory: false })).toBe("create");
		expect(resolveVfxIntent({ ...existing, hasAnnotations: true })).toBe("redesign");
		expect(resolveVfxIntent({ ...existing, adaptExisting: true })).toBe("retime");
	});
	it("excludes generated briefs and retains only actual edits across sessions", () => {
		const brief = "【全局公共规则（跨视频偏好）】\n深色\n【当前风格「重做」专属规则】";
		const feedback = (content: string, instruction?: string) =>
			extractVfxFeedback({ role: "user", content, instruction });
		expect(feedback(brief)).toBe("");
		expect(feedback(brief + "\n【本条视频额外具体要求】\n请少用卡片")).toBe("请少用卡片");
		expect(feedback("按「手绘」风格包装视频", "")).toBe("");
		expect(feedback("原剪辑母带（input/base-cut.mp4）已更新")).toBe("");
		expect(feedback("请按照「科技教程」风格对这条视频进行实时特效包装：")).toBe("");
		expect(extractVfxFeedback({ role: "assistant", content: brief })).toBe("");
	});
});
