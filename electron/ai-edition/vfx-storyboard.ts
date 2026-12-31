import { z } from "zod";

const prose = z.string().trim().min(1);
const seconds = z.number().finite().nonnegative();
const beatSchema = z.object({
	startSec: seconds,
	peakSec: seconds,
	endSec: seconds,
	zoneId: z.string().trim().min(1).optional(),
	targetId: z.string().trim().min(1).optional(),
	goal: prose,
	relation: prose,
	layout: prose,
	motion: prose,
	textOnly: z.boolean(),
	action: prose,
	transition: prose,
	assets: z.array(z.object({ need: prose, source: prose })).min(1),
	check: prose,
});
const storyboardSchema = z.object({
	concept: prose,
	rhythm: prose,
	beats: z.array(beatSchema).min(1),
});
export type VfxStoryboard = z.infer<typeof storyboardSchema>;
type Beat = VfxStoryboard["beats"][number];

// Keep the model's compact JSON example type-checked alongside the parser.
const example: VfxStoryboard = {
	concept: "贯穿全片的视觉对象、视角或核心问题",
	rhythm: "哪些地方铺垫、加速、停留、回收，以及依据",
	beats: [
		{
			startSec: 0,
			peakSec: 1.2,
			endSec: 3,
			goal: "观众从画面能看懂什么",
			relation: "信息关系类别",
			layout: "主构图类型",
			motion: "主运动类型",
			textOnly: false,
			action: "主体原先的状态，什么动作使它怎样变化，结果停在哪里",
			transition: "如何承接前一段的对象、位置、视线或动作，或为何切断",
			assets: [{ need: "需要看见的对象或证据", source: "实际来源或具体制作方式" }],
			check: "可从成片核对的具体结果和应避免的误读",
		},
	],
};

export const STORYBOARD_INSTRUCTIONS = [
	"## 先策划再实现",
	"按观众理解发生变化的时刻分段。无口播时依据画面动作、声音或剪辑转折。镜头数量、时长、密度由内容决定，允许长镜头、停顿和有意重复。原片已说明问题时保留原片。重要关系要在物体、空间、时间或真实操作中可见。",
	"将分镜写入 work/storyboard.json。文件只含合法 JSON，所有字段必填，字符串非空。下例只展示字段形状，请自行决定内容与时间。",
	JSON.stringify(example),
	"beats 按时间连续覆盖全片，含原画停留段。单位为秒，从 0 开始，前段 endSec 等于后段 startSec，末段 endSec 等于母带时长。每段 startSec < peakSec < endSec，peakSec 选关键动作或关系最可辨认的瞬间。",
	"relation、layout、motion 各用简短、稳定的类别名，相同机制沿用相同名称，不加序号或主题词。motion 描述主体变化，静止可写 hold。排除字幕、固定人像小窗和装饰后，主要信息只靠文字或数字表达时 textOnly 为 true。文字主导符合创意时可以保留。",
	"每段 assets 至少一项。说明素材需求和可核实来源，如原片时间范围、可用素材路径、自绘结构与依据。策划时写明预定来源和缺失时的替代方案，制作后同步实际来源。禁止虚构截图、数据和来源。",
	"验收时按 check 核对动作前、中、后及相邻镜头。遮住标题后关系还看得懂吗？不同关系是否被同一模板误导？重复是否服务节奏？衔接是否保留观众需要追踪的对象？如有问题修改具体画面和分镜，不能仅更改分类名来消除提示。",
].join("\n");

export interface StoryboardAnalysis {
	errors: string[];
	warnings: string[];
	samples: number[];
	stats: {
		beatCount: number;
		textOnlySec: number;
		distinctLayouts: number;
		distinctMotions: number;
	};
}

const SEAM_EPSILON = 1e-6;

function validateTiming(beats: Beat[], durationSec: number): string[] {
	const errors: string[] = [];
	let cursor = 0;
	for (const [index, beat] of beats.entries()) {
		const { startSec, peakSec, endSec } = beat;
		if (Math.abs(startSec - cursor) > SEAM_EPSILON) {
			const issue = startSec > cursor ? "有缺口" : "重叠或乱序";
			errors.push(`beats[${index}].startSec 应为 ${cursor}s，当前 ${startSec}s 造成时间段${issue}`);
		}
		if (!(startSec < peakSec && peakSec < endSec && peakSec < durationSec)) {
			errors.push(
				`beats[${index}] 的 peakSec 必须在段内且早于片尾，请检查 startSec、peakSec 和 endSec`,
			);
		}
		cursor = endSec;
	}
	// Accept timecodes rounded to hundredths in the plan.
	if (Math.abs(cursor - durationSec) > 0.01) {
		errors.push(`末段 endSec 应为母带时长 ${durationSec}s，当前为 ${cursor}s`);
	}
	return errors;
}

function key(label: string): string {
	return label
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
}

function groupBy(beats: Beat[], field: "layout" | "motion" | "relation"): Beat[][] {
	const groups = new Map<string, Beat[]>();
	for (const beat of beats) {
		const name = key(beat[field]);
		const group = groups.get(name);
		if (group) group.push(beat);
		else groups.set(name, [beat]);
	}
	return Array.from(groups.values()).sort((a, b) => b.length - a.length);
}

function repetition(groups: Beat[][], total: number) {
	for (const group of groups) {
		if (group.length < 3) continue;
		let streak = 1;
		for (let i = 1; i < group.length; i++) {
			const gap = group[i].startSec - group[i - 1].endSec;
			streak = Math.abs(gap) <= SEAM_EPSILON ? streak + 1 : 1;
			if (streak >= 3) return { beat: group[i - 1], count: group.length };
		}
		if (group.length * 2 >= total) {
			return { beat: group[Math.floor(group.length / 2)], count: group.length };
		}
	}
}

const SAMPLE_LIMIT = 16;

/** Reserve a short motion sequence and inspect both sides of a cut. Spread the remaining frames across the timeline. */
function reviewTimes(beats: Beat[], durationSec: number, risks: Beat[]): number[] {
	// snap.mjs names images at centisecond precision and clamps at duration - 0.02.
	const lastTick = Math.max(0, Math.floor((durationSec - 0.02) * 100 + 1e-6));
	const tick = (time: number) => Math.min(lastTick, Math.max(0, Math.round(time * 100)));
	const samples = new Set<number>();
	const add = (time: number) => samples.add(tick(time));
	function around({ startSec, peakSec, endSec }: Beat) {
		return [
			peakSec - Math.min(0.35, (peakSec - startSec) * 0.8),
			peakSec + Math.min(0.35, (endSec - peakSec) * 0.8),
		];
	}

	const focus = risks[0] ?? beats[Math.floor(beats.length / 2)];
	add(0);
	add(durationSec);
	add(focus.peakSec);
	around(focus).forEach(add);
	// A ~400 ms entrance can look identical to a hard cut in the outer pair.
	add(focus.peakSec - Math.min(0.1, (focus.peakSec - focus.startSec) * 0.4));
	add(focus.peakSec + Math.min(0.1, (focus.endSec - focus.peakSec) * 0.4));
	const cut = Math.max(1, beats.indexOf(focus));
	if (cut < beats.length) {
		const left = beats[cut - 1];
		const right = beats[cut];
		add(left.endSec - Math.min(0.12, (left.endSec - left.startSec) / 3));
		add(right.startSec + Math.min(0.12, (right.endSec - right.startSec) / 3));
	}
	for (const beat of risks) {
		if (samples.size >= SAMPLE_LIMIT - 2) break;
		add(beat.peakSec);
	}

	// Prefer the least represented interval, even when many beats are clustered together.
	function fill(times: number[]) {
		const candidates = new Set(times.map(tick));
		while (samples.size < SAMPLE_LIMIT) {
			let best = 0;
			let bestDistance = 0;
			for (const candidate of candidates) {
				let distance = Infinity;
				for (const chosen of samples) distance = Math.min(distance, Math.abs(chosen - candidate));
				if (distance > bestDistance) {
					bestDistance = distance;
					best = candidate;
				}
			}
			if (!bestDistance) break;
			samples.add(best);
		}
	}
	fill(beats.map((beat) => beat.peakSec));
	fill(beats.flatMap(around));
	return [...samples].sort((a, b) => a - b).map((t) => t / 100);
}

/** Metadata can flag risks for review. It cannot establish what the rendered pixels show. */
export function analyzeStoryboard(value: unknown, durationSec: number): StoryboardAnalysis {
	const result: StoryboardAnalysis = {
		errors: [],
		warnings: [],
		samples: [],
		stats: { beatCount: 0, textOnlySec: 0, distinctLayouts: 0, distinctMotions: 0 },
	};
	if (!Number.isFinite(durationSec) || durationSec <= 0) {
		result.errors.push("母带时长必须是大于 0 的有限秒数");
		return result;
	}
	const parsed = storyboardSchema.safeParse(value);
	if (!parsed.success) {
		result.errors = parsed.error.issues.map(
			(issue) => `${issue.path.join(".") || "work/storyboard.json"} ${issue.message}`,
		);
		return result;
	}
	const { beats } = parsed.data;
	result.errors = validateTiming(beats, durationSec);
	if (result.errors.length) return result;
	const layouts = groupBy(beats, "layout");
	const motions = groupBy(beats, "motion");
	const textOnlySec = beats.reduce(
		(total, beat) =>
			total + (beat.textOnly ? Math.min(durationSec, beat.endSec) - beat.startSec : 0),
		0,
	);
	result.stats = {
		beatCount: beats.length,
		textOnlySec: Number(textOnlySec.toFixed(3)),
		distinctLayouts: layouts.length,
		distinctMotions: motions.length,
	};

	const risks: Beat[] = [];
	// Keep room for a second conflict, e.g. a recurring title design must not crowd out
	// a process diagram incorrectly reused for parallel roles elsewhere in the film.
	const conflicts = layouts
		.filter((group) => group.length > 1)
		.map((group) => groupBy(group, "relation"))
		.filter((relations) => relations.length > 1)
		.slice(0, 2);
	for (const relations of conflicts) {
		const examples = relations.slice(0, 3).map(([beat]) => beat);
		const labels = examples.map((beat) => `${beat.peakSec}s 的${beat.relation}`).join("、");
		result.warnings.push(`不同语义复用布局「${examples[0].layout}」，请核对${labels}是否准确。`);
		risks.push(examples[1], examples[0], ...examples.slice(2));
	}
	if (textOnlySec >= durationSec / 2) {
		result.warnings.push(`纯文字或数字占 ${result.stats.textOnlySec}s，请确认文字主导符合创意。`);
	}
	for (const [field, groups, label] of [
		["layout", layouts, "布局"],
		["motion", motions, "运动"],
	] as const) {
		const frequent = repetition(groups, beats.length);
		if (frequent) {
			const { beat, count } = frequent;
			result.warnings.push(
				`${label}「${beat[field]}」重复使用 ${count} 段，请复核 ${beat.peakSec}s 附近的节奏。`,
			);
			risks.push(beat);
		}
	}
	result.samples = reviewTimes(beats, durationSec, risks);
	return result;
}
