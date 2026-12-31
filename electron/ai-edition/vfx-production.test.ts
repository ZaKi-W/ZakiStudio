// Isolated filesystem tests. No model, media, network, or Electron windows.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyDocument } from "../../src/lib/ai-edition/schema";
import * as agy from "./antigravity-cli";
import { frameLuma, frameWarnings } from "./vfx-frame-analysis";
import {
	computeEditFingerprint,
	computeSourceMediaFingerprint,
	VfxPackagingService,
} from "./vfx-packaging-service";
import { inspectionTimes } from "./vfx-production";
import * as runtime from "./vfx-scene-runtime";
import type { VfxStoryboard } from "./vfx-storyboard";

const storyboard: VfxStoryboard = {
	concept: "对照",
	rhythm: "停留",
	beats: [
		{
			startSec: 0,
			endSec: 5,
			peakSec: 2.5,
			goal: "显示差异",
			relation: "对照",
			layout: "并列",
			motion: "揭示",
			textOnly: false,
			action: "切换同位置的两种状态",
			transition: "定格",
			assets: [{ need: "画面", source: "原片" }],
			check: "保持参照点不变",
		},
	],
};
const scene =
	'<video id="base-video"></video><script src="../input/scene-runtime.js"></script><script>ZakiVFX.onFrame(()=>{})</script>';

describe("VFX production with simulated CLI and renderer", () => {
	let temp: string;
	let service: VfxPackagingService;
	const document = createEmptyDocument({ projectId: "test", title: "test" });
	const projectId = "test";
	let prompts: string[];
	let output: string;
	let work: string;
	let workspace: string;
	let decisions: string[];
	let build: (prompt: string) => Promise<void>;
	let planWrites: number;
	let invalidPlan: boolean;

	const turn = (instruction: string) =>
		service.runPackagingTurn({
			projectId,
			document,
			instruction,
			prompt: "【全局公共规则】\n固定偏好\n【本条视频额外具体要求】\n" + instruction,
			displayMessage: instruction,
			engine: "antigravity-cli",
		});

	beforeEach(async () => {
		temp = await fs.mkdtemp(path.join(os.tmpdir(), "vfx-production-"));
		service = new VfxPackagingService(temp);
		workspace = service.getWorkspaceDir(projectId);
		work = path.join(workspace, "work");
		output = path.join(workspace, "output", "scene.html");
		const baseCut = {
			filePath: path.join(workspace, "input", "base-cut.mp4"),
			editFingerprint: computeEditFingerprint(document),
			sourceMediaFingerprint: computeSourceMediaFingerprint(document),
			width: 1920,
			height: 1080,
			durationSec: 5,
			fps: 30,
			hasAudio: false,
			fileSizeBytes: 128,
			bakedAt: new Date().toISOString(),
		};
		await fs.mkdir(path.dirname(baseCut.filePath), { recursive: true });
		await fs.writeFile(baseCut.filePath, "simulated");
		await fs.writeFile(path.join(workspace, "state.json"), JSON.stringify({ baseCut }));
		vi.spyOn(runtime.VfxSnapshotServer.prototype, "ensureStarted").mockResolvedValue({
			endpoint: "",
			token: "",
		});
		vi.spyOn(runtime, "captureVfxSceneSnapshots").mockImplementation(async (options) => {
			await fs.mkdir(options.outputDir, { recursive: true });
			return Promise.all(
				options.times.map(async (timeSec) => {
					const filePath = path.join(options.outputDir, "snap_" + timeSec.toFixed(2) + "s.jpg");
					await fs.writeFile(filePath, "simulated");
					options.inspection?.onProbe({ timeSec, luma: [1, 30, Math.floor(timeSec * 10)] });
					return { timeSec, filePath };
				}),
			);
		});
		prompts = [];
		decisions = [];
		planWrites = 0;
		invalidPlan = false;
		build = async () => fs.writeFile(output, scene + prompts.length);
		vi.spyOn(agy, "runAntigravityTurn").mockImplementation(async ({ prompt }) => {
			prompts.push(prompt);
			if (prompt.includes("阶段一 ·")) {
				planWrites++;
				await fs.writeFile(
					path.join(work, "storyboard.json"),
					JSON.stringify(invalidPlan && planWrites === 1 ? {} : storyboard),
				);
			} else if (prompt.includes("阶段三 ·")) {
				const decision = decisions.shift() ?? "pass";
				const { frames } = JSON.parse(
					await fs.readFile(path.join(work, "inspection.json"), "utf8"),
				) as { frames: { timeSec: number }[] };
				await fs.writeFile(
					path.join(work, "review.json"),
					JSON.stringify({
						decision: decision === "incomplete" ? "pass" : decision,
						evidence: "第 2 秒保持参照点",
						fixes: decision === "revise" ? ["2s 动作提前，请延后"] : [],
						observedTimes: decision === "incomplete" ? [] : frames.map((frame) => frame.timeSec),
						summary: "已完成对照设计",
					}),
				);
			} else await build(prompt);
			return { ok: true, text: "已修改", exitCode: 0, conversationId: null };
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(temp, { recursive: true, force: true });
	});

	it("validates before building and resamples the repaired candidate before activation", async () => {
		invalidPlan = true;
		decisions = ["revise", "pass"];
		const res = await turn("解释差异");
		expect(res.error).toBeUndefined();
		expect(res.state.running).toBe(false);
		expect(res.state.versions).toHaveLength(1);
		expect(res.version).toMatchObject({ label: "v1", intent: "create", summary: "已完成对照设计" });
		expect(planWrites).toBe(2);
		expect(prompts).toHaveLength(6);
		expect(prompts[4]).toContain("2s 动作提前");
		expect(runtime.captureVfxSceneSnapshots).toHaveBeenCalledTimes(2);
		const folder = path.dirname(res.version?.filePath ?? "");
		expect(await fs.readFile(path.join(folder, "scene.html"), "utf8")).toContain(
			"./.zaki/scene-runtime.js",
		);
		expect(await fs.readFile(path.join(folder, ".zaki", "scene-runtime.js"), "utf8")).toContain(
			"ZakiVFX",
		);
		expect(await fs.readFile(path.join(folder, ".zaki", "review.json"), "utf8")).toContain(
			'"pass"',
		);
		expect(
			await fs.readFile(
				path.join(folder, ".zaki", "work", "inspection-frames", "snap_2.50s.jpg"),
				"utf8",
			),
		).toBe("simulated");
	});

	it("does not inherit a scene when remaking, then patches the selected branch including assets", async () => {
		const first = await turn("设计对照");
		const original = await fs.readFile(output, "utf8");
		build = async () => {
			await expect(fs.access(output)).rejects.toMatchObject({ code: "ENOENT" });
			await fs.writeFile(output, scene + "remade");
		};
		const second = await turn("重新制作");
		expect(second.version?.intent).toBe("remake");
		expect(prompts[3]).not.toContain("设计对照");
		await service.selectVersion(projectId, document, first.version?.id ?? null);
		prompts = [];
		build = async () => {
			expect(await fs.readFile(output, "utf8")).toBe(original);
			await fs.writeFile(path.join(workspace, "output", "asset.svg"), "<svg/>");
		};
		const patched = await turn("替换这个图标");
		expect(patched.version).toMatchObject({ intent: "patch", parentVersionId: first.version?.id });
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("固定偏好");
		expect(prompts[0]).not.toContain("重新制作");
		expect(await fs.readFile(second.version?.filePath ?? "", "utf8")).toContain("remade");
		const fresh = await service.resetSession(projectId, document);
		expect(fresh.historyFeedbackMessages).toEqual(["设计对照", "重新制作", "替换这个图标"]);
		expect(fresh.messages).toEqual([]);
	});

	it("keeps old scenes without a storyboard editable, including timing-only adaptations", async () => {
		const first = await turn("设计对照");
		const folder = path.dirname(first.version?.filePath ?? "");
		await fs.rm(path.join(folder, ".zaki"), { recursive: true, force: true });
		prompts = [];
		build = async () => fs.writeFile(output, scene + "retimed");
		const result = await service.runPackagingTurn({
			projectId,
			document,
			prompt: "对齐时间轴",
			adaptExisting: true,
			engine: "antigravity-cli",
		});
		expect(result.version?.intent).toBe("retime");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("适配剪辑");
		expect(prompts[0]).not.toContain("阶段一 ·");
		expect(result.state.messages.at(-2)?.instruction).toBe("");
	});

	it("rejects an edit made during a read-only review", async () => {
		const realRender = vi.mocked(runtime.captureVfxSceneSnapshots).getMockImplementation();
		if (!realRender) throw new Error("Missing test double");
		vi.mocked(runtime.captureVfxSceneSnapshots).mockImplementationOnce(async (options) => {
			const frames = await realRender(options);
			await fs.appendFile(options.sceneHtmlPath, "unexpected change");
			return frames;
		});
		const result = await turn("设计");
		expect(result.error).toContain("审片期间");
		expect(result.state.versions).toEqual([]);
	});

	it("reports an unavailable reviewer without looping or approving the scene", async () => {
		decisions = ["unavailable"];
		const result = await turn("设计");
		expect(result.error).toContain("无法查看合成帧");
		expect(result.state.versions).toEqual([]);
		expect(prompts).toHaveLength(3);
	});

	it("rolls back after the bounded review loop and keeps the last accepted archive", async () => {
		const first = await turn("设计对照");
		const before = await fs.readFile(output, "utf8");
		decisions = ["revise", "revise", "revise"];
		const failed = await turn("全片优化");
		expect(failed.success).toBe(false);
		expect(failed.error).toContain("返工后");
		expect(failed.state.activeVersionId).toBe(first.version?.id);
		expect(await fs.readFile(output, "utf8")).toBe(before);
		expect(await fs.readdir(path.join(workspace, "versions"))).toEqual([first.version?.id]);
	});

	it("never accepts a partial review even if the CLI says it succeeded", async () => {
		decisions = ["incomplete", "incomplete"];
		const failed = await turn("设计");
		expect(failed.error).toContain("审片结论");
		expect(failed.state.versions).toEqual([]);
	});

	it("repairs a broken render, without trusting scene size or modification time", async () => {
		vi.mocked(runtime.captureVfxSceneSnapshots).mockRejectedValueOnce(
			new Error("resource missing"),
		);
		const repaired = await turn("设计");
		expect(repaired.success).toBe(true);
		expect(prompts[2]).toContain("resource missing");
	});

	it("does not archive a file left by an aborted run or re-run the model", async () => {
		build = async () => {
			await fs.writeFile(output, scene + "partial");
			service.cancelRun(projectId);
		};
		const result = await turn("设计");
		expect(result.error).toMatch(/Cancelled/);
		expect(result.state.versions).toHaveLength(0);
		expect(prompts).toHaveLength(2);
		expect(runtime.captureVfxSceneSnapshots).not.toHaveBeenCalled();
		await expect(fs.access(output)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("does not archive unchanged output or silently publish a failed CLI result", async () => {
		const first = await turn("设计");
		build = async () => undefined;
		const unchanged = await turn("调整文字");
		expect(unchanged.error).toContain("没有变化");
		vi.mocked(agy.runAntigravityTurn).mockImplementationOnce(async () => {
			await fs.writeFile(output, scene + "partial");
			return { ok: false, exitCode: 1, conversationId: null, text: "", error: "engine failed" };
		});
		const failed = await turn("修复错字");
		expect(failed.error).toBe("engine failed");
		expect(failed.state.activeVersionId).toBe(first.version?.id);
		expect(await fs.readFile(output, "utf8")).not.toContain("partial");
	});

	it("P1-5: blocks sealing during patch/retime when critical canvas visibility diagnostics are reported", async () => {
		const initial = await turn("设计对照");
		expect(initial.error).toBeUndefined();

		let patchAttempts = 0;
		vi.spyOn(runtime, "captureVfxSceneSnapshots").mockImplementation(async (options) => {
			await fs.mkdir(options.outputDir, { recursive: true });
			patchAttempts += 1;
			if (patchAttempts === 1) {
				options.inspection?.onDiagnostics?.([
					{
						code: "ancestor_occludes_peak",
						severity: "error",
						zoneId: "nested",
						elementId: "c",
						message: 'Element "c" peak (2.00s) is occluded by ancestor "a" finishing at 4.00s.',
					},
				]);
			}
			return Promise.all(
				options.times.map(async (timeSec) => {
					const filePath = path.join(options.outputDir, "snap_" + timeSec.toFixed(2) + "s.jpg");
					await fs.writeFile(filePath, "simulated");
					options.inspection?.onProbe({ timeSec, luma: [1, 30, Math.floor(timeSec * 10)] });
					return { timeSec, filePath };
				}),
			);
		});

		const patched = await turn("把第 2 秒标题改成 5min");
		expect(patched.error).toBeUndefined();
		expect(patchAttempts).toBe(2);
		expect(prompts.some((p) => p.includes("ancestor_occludes_peak"))).toBe(true);
	});
});

it("spreads a bounded set of review times even with many annotations", () => {
	const times = inspectionTimes(
		45,
		Array.from({ length: 16 }, (_, i) => i * 3),
		Array.from({ length: 30 }, (_, i) => i + 0.1),
	);
	expect(times.length).toBeLessThanOrEqual(20);
	expect(times).toEqual(expect.arrayContaining([0, 0.1, 44.98]));
	expect(new Set(times).size).toBe(times.length);
});

it("measures coarsely flat, static and repeated frames without rejecting them", () => {
	const luma = frameLuma(Uint8Array.from([50, 50, 50, 255, 50, 50, 50, 255]));
	expect(luma).toEqual([50, 50]);
	expect(frameWarnings([0, 0.2, 5].map((timeSec) => ({ timeSec, luma })))).toHaveLength(3);
});
