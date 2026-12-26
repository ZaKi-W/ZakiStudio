import { describe, expect, it } from "vitest";
import { analyzeStoryboard, STORYBOARD_INSTRUCTIONS, type VfxStoryboard } from "./vfx-storyboard";

type Beat = VfxStoryboard["beats"][number];

function beat(startSec: number, endSec: number, edits: Partial<Beat> = {}): Beat {
	return {
		startSec,
		peakSec: (startSec + endSec) / 2,
		endSec,
		goal: "看清开关如何影响预览",
		relation: "因果",
		layout: "录屏局部",
		motion: "焦点转移",
		textOnly: false,
		action: "勾选后右侧预览显示网格",
		transition: "跟随光标移入设置区",
		assets: [{ need: "设置面板", source: "母带操作录屏" }],
		check: "网格在勾选后出现，开关和结果可同时看见",
		...edits,
	};
}

function board(...beats: Beat[]): VfxStoryboard {
	return { concept: "以操作结果组织画面", rhythm: "操作前铺垫，结果出现后停留", beats };
}

describe("storyboard contract", () => {
	it("keeps the supplied JSON shape in sync with the validator", () => {
		const example = STORYBOARD_INSTRUCTIONS.split("\n").find((line) => line.startsWith("{"));
		expect(STORYBOARD_INSTRUCTIONS).toContain("work/storyboard.json");
		expect(analyzeStoryboard(JSON.parse(example ?? "null"), 3).errors).toEqual([]);
	});

	it.each([0, -1, NaN, Infinity])("rejects invalid duration %s", (durationSec) => {
		expect(analyzeStoryboard(board(beat(0, 3)), durationSec).errors.length).toBeGreaterThan(0);
	});

	it.each([
		[null, "work/storyboard.json"],
		[board(), "beats"],
		[{ ...board(beat(0, 3)), concept: " " }, "concept"],
		[board(beat(0, 3, { action: "" })), "beats.0.action"],
		[board(beat(0, 3, { assets: [] })), "beats.0.assets"],
		[board(beat(0, 3, { assets: [{ need: "图表", source: "   " }] })), "beats.0.assets.0.source"],
		[{ ...board(), beats: [{ ...beat(0, 3), textOnly: "false" }] }, "beats.0.textOnly"],
		[board(beat(0, 3, { peakSec: NaN })), "beats.0.peakSec"],
		[board(beat(-1, 3)), "beats.0.startSec"],
	] as const)("reports structural errors with a field path %#", (invalid, field) => {
		const result = analyzeStoryboard(invalid, 3);
		expect(result.errors.join(" ")).toContain(field);
		expect(result.samples).toEqual([]);
	});

	it.each([
		[board(beat(0.4, 6)), "缺口"],
		[board(beat(0, 2), beat(2.25, 6)), "缺口"],
		[board(beat(0, 4), beat(3.5, 6)), "重叠"],
		[board(beat(0, 3), beat(3, 3), beat(3, 6)), "peakSec"],
		[board(beat(0, 6, { peakSec: 0 })), "peakSec"],
		[board(beat(0, 6, { peakSec: 6 })), "peakSec"],
		[board(beat(0, 5.95)), "末段"],
		[board(beat(0, 6.05)), "末段"],
	] as const)("rejects uncovered or impossible timing %#", (invalid, issue) => {
		const result = analyzeStoryboard(invalid, 6);
		expect(result.errors.join(" ")).toContain(issue);
		expect(result.samples).toEqual([]);
	});

	it("permits rounded master duration and floating-point seams", () => {
		const plan = board(beat(0, 0.1 + 0.2), beat(0.3, 5.45));
		expect(analyzeStoryboard(plan, 5.447).errors).toEqual([]);
	});
});

describe("storyboard review", () => {
	it("accepts distinct visual evidence for a screen tutorial and a data comparison", () => {
		const plan = board(
			beat(0, 4),
			beat(4, 10, {
				goal: "比较两次导出的文件体积",
				relation: "对比",
				layout: "同尺度双轴对照",
				motion: "共基线展开",
				action: "同一基线同时展开两条长度，停留展示各自的值",
				transition: "导出结果进入对比视图",
				assets: [{ need: "两次体积和单位", source: "原片 4.2s、6.1s 文件属性" }],
				check: "两数按相同单位和比例绘制",
			}),
		);
		const result = analyzeStoryboard(plan, 10);
		expect(result.errors).toEqual([]);
		expect(result.warnings).toEqual([]);
		expect(result.stats).toEqual({
			beatCount: 2,
			distinctLayouts: 2,
			distinctMotions: 2,
			textOnlySec: 0,
		});
		expect(result.samples).toEqual(
			expect.arrayContaining([2, 3.88, 4.12, 6.65, 6.9, 7, 7.1, 7.35]),
		);
	});

	it("keeps an uninterrupted observational shot without imposing a cut quota", () => {
		const plan: VfxStoryboard = {
			concept: "无口播，观察织机运动",
			rhythm: "保持原镜，等待梭子穿过织面",
			beats: [
				beat(0, 35, {
					goal: "辨认丝线交错的位置",
					relation: "观察",
					layout: "原画",
					motion: "hold",
					action: "保留原片中梭子从左向右的完整运动",
					transition: "开场保持织机全景",
					assets: [{ need: "织机长镜头", source: "母带 0–35s" }],
					check: "织面和梭子无遮挡",
				}),
			],
		};
		const result = analyzeStoryboard(plan, 35);
		expect(result.errors).toEqual([]);
		expect(result.warnings).toEqual([]);
		expect(result.samples).toEqual([0, 17.15, 17.4, 17.5, 17.6, 17.85, 34.98]);
	});

	it("flags repeated motion and layout across semantic relations without blocking a render", () => {
		const plan = board(
			beat(0, 4, { relation: "顺序", layout: "Four-Step", motion: "POP" }),
			beat(4, 8, { relation: "并列", layout: "four_step", motion: "ｐｏｐ" }),
			beat(8, 12, { relation: "协作", layout: "four step", motion: "pop" }),
		);
		const result = analyzeStoryboard(plan, 12);
		expect(result.errors).toEqual([]);
		expect(result.stats.distinctLayouts).toBe(1);
		expect(result.stats.distinctMotions).toBe(1);
		expect(result.warnings).toEqual([
			expect.stringMatching(/不同语义.*顺序.*并列.*协作/),
			expect.stringMatching(/布局.*重复/),
			expect.stringMatching(/运动.*重复/),
		]);
		expect(result.samples).toEqual(expect.arrayContaining([2, 3.88, 4.12, 5.65, 6, 6.35, 10]));
	});

	it("identifies consecutive repetition even when it is a minority of the film", () => {
		const beats = Array.from({ length: 9 }, (_, i) =>
			beat(i, i + 1, { layout: i >= 4 && i <= 6 ? "侧栏" : `构图${i}`, motion: `运动${i}` }),
		);
		expect(analyzeStoryboard(board(...beats), 9).warnings).toEqual([
			expect.stringMatching(/布局.*侧栏.*3 段/),
		]);
	});

	it("flags a dominant motion even when its occurrences are separated by cuts", () => {
		const beats = Array.from({ length: 6 }, (_, i) =>
			beat(i, i + 1, { layout: `构图${i}`, motion: i % 2 ? "划入" : `运动${i}` }),
		);
		const result = analyzeStoryboard(board(...beats), 6);
		expect(result.warnings).toEqual([expect.stringMatching(/运动.*划入.*3 段.*3.5s/)]);
		expect(result.samples).toContain(3.5);
	});

	it("weighs typography by duration and allows intentional text-driven pieces", () => {
		const title = { textOnly: true, motion: "字距收拢", layout: "居中标题" };
		const brief = board(beat(0, 1, title), beat(1, 2, title), beat(2, 10));
		expect(analyzeStoryboard(brief, 10).warnings).toEqual([]);
		const long = board(beat(0, 8, title), beat(8, 9), beat(9, 10));
		const result = analyzeStoryboard(long, 10);
		expect(result.errors).toEqual([]);
		expect(result.stats.textOnlySec).toBe(8);
		expect(result.warnings).toEqual([expect.stringContaining("纯文字或数字占 8s")]);
	});

	it("reserves distant conflicting beats and distributes a bounded, reproducible sample", () => {
		const beats = Array.from({ length: 100 }, (_, i) =>
			beat(i, i + 1, {
				layout: i === 9 || i === 93 ? "节点序列" : `构图${i}`,
				relation: i === 93 ? "并列" : "先后",
			}),
		);
		const plan = board(...beats);
		const { samples } = analyzeStoryboard(plan, 100);
		expect(samples.length).toBe(16);
		expect(samples).toEqual([...new Set(samples)].sort((a, b) => a - b));
		expect(samples).toEqual(expect.arrayContaining([0, 9.5, 92.88, 93.12, 93.5, 99.98]));
		expect(samples.some((t) => t > 25 && t < 45)).toBe(true);
		expect(analyzeStoryboard(plan, 100).samples).toEqual(samples);
	});

	it("samples a reused diagram even if a more common title layout has a different conflict", () => {
		const relations = ["顺序", "并列", "协作"];
		const beats = Array.from({ length: 28 }, (_, i) => {
			const diagram = [16, 21, 24].indexOf(i);
			return beat(i, i + 1, {
				layout: diagram >= 0 ? "四点连线" : "文字标题",
				relation: diagram >= 0 ? relations[diagram] : i % 2 ? "提出问题" : "结论",
				textOnly: diagram < 0,
			});
		});
		const { samples, warnings } = analyzeStoryboard(board(...beats), 28);
		expect(warnings.join(" ")).toMatch(/不同语义.*四点连线.*顺序.*并列.*协作/);
		expect(samples).toEqual(expect.arrayContaining([0.5, 1.5, 16.5, 21.5, 24.5]));
		expect(samples.length).toBeLessThanOrEqual(16);
	});

	it("deduplicates timestamps that would map to the same JPEG on a short clip", () => {
		expect(analyzeStoryboard(board(beat(0, 0.02)), 0.02).samples).toEqual([0]);
	});
});
