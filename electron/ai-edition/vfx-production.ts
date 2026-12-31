import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
	buildVfxDirectorPrompt,
	needsStoryboard,
	type VfxDirection,
	type VfxPhase,
} from "./vfx-direction";
import { readVfxJson, type VfxDraft } from "./vfx-draft";
import { type FrameProbe, frameWarnings } from "./vfx-frame-analysis";
import { captureVfxSceneSnapshots } from "./vfx-scene-runtime";
import { analyzeStoryboard, type StoryboardAnalysis } from "./vfx-storyboard";

const reviewSchema = z.object({
	decision: z.enum(["pass", "revise", "unavailable"]),
	observedTimes: z.array(z.number().finite()).default([]),
	evidence: z.string().trim().min(1),
	fixes: z.array(z.string().trim().min(1)),
	summary: z.string().trim().min(1),
});

interface VfxProduction {
	direction: VfxDirection;
	draft: VfxDraft;
	annotationTimes: number[];
	signal: AbortSignal;
	status: (message: string) => void;
	run: (phase: VfxPhase, prompt: string, images?: string[]) => Promise<string>;
}

export function inspectionTimes(duration: number, samples: number[], annotations: number[]) {
	const last = Math.max(0, duration - 0.02);
	const times = new Set<number>();
	const add = (time: number) => {
		if (Number.isFinite(time) && times.size < 20) {
			times.add(Number(Math.max(0, Math.min(time, last)).toFixed(2)));
		}
	};
	const targets = annotations.filter(Number.isFinite);
	targets.slice(0, 8).forEach(add);
	if (targets.length) {
		add(targets[0] - 0.2);
		add(targets[0] + 0.2);
	}
	// When annotations compete with storyboard samples, keep the ends and
	// spread the remaining observations over the entire running time.
	const sequence = samples.length ? samples : [0, duration * 0.5, last];
	const count = Math.min(20 - times.size, sequence.length);
	for (let i = 0; i < count; i++) {
		add(sequence[Math.round((i * (sequence.length - 1)) / Math.max(1, count - 1))]);
	}
	sequence.forEach(add);
	return [...times].sort((a, b) => a - b);
}

function describeError(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 1600);
}

async function inspectPlan(file: string, duration: number): Promise<StoryboardAnalysis> {
	const report = analyzeStoryboard(await readVfxJson(file), duration);
	if (report.errors.length) throw new Error(report.errors.slice(0, 8).join("\n"));
	return report;
}

// Models get separate contexts for planning and criticism. No automatic retries
// for CLI/authentication failures. Both creative and technical retries are bounded.
export async function produceVfxScene(options: VfxProduction) {
	const { direction, draft, annotationTimes, signal, status, run } = options;
	const { workspaceDir, baseCut, intent } = direction;
	const planned = needsStoryboard(intent);
	const work = path.join(workspaceDir, "work");
	const storyboard = path.join(work, "storyboard.json");
	const reviewFile = path.join(work, "review.json");
	const call = async (phase: VfxPhase, feedback = "", images?: string[]) => {
		signal.throwIfAborted();
		const result = await run(phase, buildVfxDirectorPrompt(direction, phase, feedback), images);
		signal.throwIfAborted();
		return result;
	};

	let plan: StoryboardAnalysis | undefined;
	if (planned) {
		status("正在分析内容、规划镜头与素材…");
		await call("plan");
		let feedback = "";
		try {
			plan = await inspectPlan(storyboard, baseCut.durationSec);
			feedback = plan.warnings.join("\n");
		} catch (error) {
			feedback = describeError(error);
		}
		if (feedback) {
			status("正在复核分镜的关系、重复与节奏…");
			await call(
				"plan",
				"检查并修订当前 work/storyboard.json，有意重复可说明理由并保留。\n" + feedback,
			);
			plan = await inspectPlan(storyboard, baseCut.durationSec);
		}
	}

	status(
		intent === "patch"
			? "正在修改指定细节…"
			: intent === "retime"
				? "正在重新对齐剪辑与字幕…"
				: "正在准备素材并制作动画…",
	);
	let summary = await call("build", plan?.warnings.join("\n"));
	let repairs = 0;
	for (;;) {
		signal.throwIfAborted();
		status("正在检查实际合成画面、素材与时间轴…");
		let candidate: Awaited<ReturnType<VfxDraft["stage"]>>;
		let frames: Awaited<ReturnType<typeof captureVfxSceneSnapshots>>;
		try {
			let rawStoryboard: unknown;
			if (
				planned ||
				(await fs.stat(storyboard).then(
					() => true,
					() => false,
				))
			) {
				rawStoryboard = await readVfxJson(storyboard);
				plan = await inspectPlan(storyboard, baseCut.durationSec);
			}
			candidate = await draft.stage();
			const probes: FrameProbe[] = [];
			const swarmDiagnostics: string[] = [];
			const criticalSwarmErrors: string[] = [];
			const times = inspectionTimes(
				baseCut.durationSec,
				planned ? (plan?.samples ?? []) : [],
				annotationTimes,
			);
			const outputDir = path.join(work, "inspection-frames");
			await fs.rm(outputDir, { recursive: true, force: true });
			frames = await captureVfxSceneSnapshots({
				sceneHtmlPath: candidate.scene,
				baseCutPath: baseCut.filePath,
				outputDir,
				width: baseCut.width,
				height: baseCut.height,
				durationSec: baseCut.durationSec,
				sourceFps: baseCut.fps,
				times,
				inspection: {
					signal,
					storyboard: rawStoryboard,
					onProbe: (probe) => probes.push(probe),
					onDiagnostics: (diags) => {
						for (const d of diags) {
							const line = `[${d.code}] ${d.message}`;
							swarmDiagnostics.push(line);
							if (d.severity === "error") {
								criticalSwarmErrors.push(line);
							}
						}
					},
				},
			});
			if (!frames.length || frames.length !== times.length) throw new Error("未取得完整合成帧");
			if (criticalSwarmErrors.length > 0) {
				throw new Error("画布时序或可见性校验失败：" + criticalSwarmErrors.slice(0, 6).join("；"));
			}
			const report = {
				intent,
				repairs,
				stats: plan?.stats,
				warnings: [...(plan?.warnings ?? []), ...frameWarnings(probes), ...swarmDiagnostics],
				frames: frames.map(({ timeSec, filePath }) => ({
					timeSec,
					file: path.relative(workspaceDir, filePath).split(path.sep).join("/"),
				})),
			};
			await fs.writeFile(path.join(work, "inspection.json"), JSON.stringify(report, null, 2));
		} catch (error) {
			signal.throwIfAborted();
			if (repairs >= 2) throw new Error("合成验收失败：" + describeError(error));
			status("正在修复合成或时间轴问题…");
			summary = await call("repair", describeError(error));
			repairs++;
			continue;
		}

		if (planned) {
			status("正在审查动作、镜头衔接与全片节奏…");
			const inspect = async (retry = "") => {
				await fs.rm(reviewFile, { force: true });
				await call(
					"review",
					retry,
					frames.map((frame) => frame.filePath),
				);
				const result = reviewSchema.safeParse(await readVfxJson(reviewFile).catch(() => null));
				if (!result.success) return null;
				if (result.data.decision === "unavailable")
					throw new Error("无法查看合成帧：" + result.data.evidence);
				const observed = result.data.observedTimes;
				if (
					result.data.decision === "pass" &&
					!frames.every(({ timeSec }) =>
						observed.some((value) => Math.abs(timeSec - value) < 0.005),
					)
				)
					return null;
				return result.data;
			};
			const review =
				(await inspect()) ??
				(await inspect(
					"审片文件缺失、格式不正确或遗漏取样。检查所有合成帧并在 work/review.json 的 observedTimes 中填写清单中的全部 timeSec。",
				));
			if (!review) throw new Error("未取得有效的审片结论，保留原版本。");
			if (review.decision === "revise" || review.fixes.length) {
				const issues = [review.evidence, ...review.fixes].join("\n").slice(0, 3000);
				if (repairs >= 2) throw new Error("返工后仍未通过审片：" + issues);
				status("正在按审片意见重做问题镜头…");
				await call("repair", issues);
				repairs++;
				continue;
			}
			summary = review.summary;
		}
		signal.throwIfAborted();
		await draft.seal(candidate);
		return { ...candidate, summary, repairs };
	}
}
