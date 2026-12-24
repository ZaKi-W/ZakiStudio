// Customizable VFX Style Presets store (persisted in localStorage).
//
// Users can:
// - Pick "None (Freeform)" to run with zero style interference (with or without extra prompt)
// - Pick any style preset and run immediately OR append extra instructions in the composer
// - Create, edit, delete, and reset style presets freely.

export interface VfxStylePreset {
	id: string;
	name: string;
	summary: string;
	prompt: string;
	builtIn?: boolean;
}

export interface VfxLiveRule {
	id: string;
	text: string;
	status: "existing" | "added" | "removed";
	/** Shared positive integer (1, 2, 3...) for mutually conflicting rules so the UI
	 *  highlights every rule in the same conflict group with the exact same color. */
	conflictGroup?: number;
	reason?: string;
}

/**
 * Splits a multi-line style preset prompt into atomic editable rule items for
 * the Live Style Debug Rules Panel.
 */
export function splitPromptToLiveRules(prompt: string): VfxLiveRule[] {
	const rawLines = prompt
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);

	const rules: VfxLiveRule[] = [];
	for (const line of rawLines) {
		// Skip pure intro header lines (e.g. "整体审美参考…：" or "【频道视觉风格与设计语言】")
		if (
			(/[:：]$/.test(line) || /^【[^】]+】$/.test(line)) &&
			rawLines.length > 1 &&
			rules.length === 0
		) {
			continue;
		}
		const cleaned = line.replace(/^(?:\d+[.、)]\s*|[-*•]\s*)/, "").trim();
		if (!cleaned) continue;
		rules.push({
			id: `rule-${rules.length + 1}`,
			text: cleaned,
			status: "existing",
		});
	}
	return rules;
}

/**
 * Serializes surviving live rules (excluding `removed` items) back into a clean
 * numbered style preset prompt.
 */
export function serializeLiveRulesToPrompt(rules: VfxLiveRule[]): string {
	const active = rules
		.filter((r) => r.status !== "removed" && r.text.trim().length > 0)
		.map((r) => r.text.trim());
	if (active.length === 0) return "";
	if (active.length === 1) return active[0];
	return active.map((text, idx) => `${idx + 1}. ${text}`).join("\n");
}

const STORAGE_KEY = "zakistudio.vfx.stylePresets.v1";
const SELECTED_KEY = "zakistudio.vfx.selectedStylePresetId.v1";
const SEEDED_BUILTINS_KEY = "zakistudio.vfx.seededBuiltInIds.v1";

export const DEFAULT_VFX_STYLE_PRESETS: VfxStylePreset[] = [
	{
		id: "te-isometric-diorama",
		name: "微缩 3D 沙盘 · 精密工业",
		summary: "Teenage Engineering 工业玩具风、暖米白+国际橙、45°等距沙盘与角落低调画中画",
		builtIn: true,
		prompt: [
			"【频道视觉风格与设计语言】",
			"1. 核心美学：微缩等距 3D 沙盘与精密工业玩具风，参考 Teenage Engineering 的硬件工业设计质感。整体克制、精密、有实体把玩感，但绝不冰冷浮夸。",
			"2. 材质与配色：主材质采用哑光暖米白塑料、喷砂拉丝铝合金、深炭黑橡胶；强调色使用高饱和度国际橙（#FF4F00），克制地用于指示灯、核心按钮、数据流或重点标注；完整场景背景使用柔和浅灰绿影棚纯色底（#DCE0DC），独立道具/组件使用纯平浅灰底（#E5E5E5）方便抠图叠加。",
			"3. 光影与镜头：柔和漫射的影棚全局光，干净的环境光遮蔽与细腻接触阴影，无刺眼高光；45度等距轴测视角，带轻微移轴微缩景深，呈现 Octane / Blender Cycles 级超清渲染质感。",
			"4. 动效规范：遵循物理机械阻尼感与清脆缓动曲线（先快后慢、带极轻微物理回弹或卡扣停顿感），模拟真实精密仪器的按键、旋钮、滑轨与机械臂运作，拒绝生硬匀速直线运动；镜头以平稳等距平移、微幅推拉聚焦为主，转场优先使用空间推镜（如推入微缩屏幕切入正片）或工位平移动画，严禁故障风（Glitch）、闪白或花哨旋转转场；画面静止时保留克制的环境微动态（指示灯规律闪烁、传送带缓慢运转、屏幕光标呼吸感闪烁），维持鲜活度但不干扰主体阅读。",
			"5. 素材与建模规范：真实素材优先，涉及软件界面、终端代码、品牌图标、操作演示时优先嵌入真实清晰的界面截图、真实图案或高还原度贴图，不做模糊糊弄的假 UI；所有 3D 道具、装置与场景元素必须贴合实际结构做精细化建模（保留倒角、接缝、散热孔、按键、线缆等真实工业细节）；坚决禁止用简单基础几何体（素色方块、圆球、圆柱、抽象多边形）偷懒代替具体物体或概念隐喻。",
			"6. 人像出镜规范：真人出镜仅用于应对平台原创审核，不是视频视觉核心；尽量避免全屏人像，需要出镜时统一以角落小窗（画中画）形式低调嵌入，面积克制、不遮挡核心内容；不对人像和实拍背景做特写放大、居中强调或视觉聚焦，把观众注意力始终留在 3D 画面、录屏演示与干货信息上。",
			"7. 字体与排版：标题用粗体无衬线黑体（立体哑光白或深炭黑），参数、编号、标签统一用等宽字体（Monospace）；构图留白充足，视觉重心居中，兼容横屏与竖屏裁剪。",
			"8. 视觉禁忌：严禁霓虹灯、赛博朋克紫蓝发光、廉价渐变、杂乱堆砌以及 AI 生成的写实人脸。",
		].join("\n"),
	},
	{
		id: "tech-tutorial-ui",
		name: "科技教程 · 真实 UI",
		summary: "真人全屏主角 + 精致暗黑 macOS 终端/现代卡片，禁用简笔画",
		builtIn: true,
		prompt: [
			"整体审美参考 Apple 发布会、影视飓风与 Linear 官网：",
			"1. 真人原画面始终作为全屏主角，只在关键节点配合轻微平滑推拉、局部景深虚化或柔和暗角，绝不把真人缩成小框塞角落。",
			"2. 禁止用 Canvas 2D 手画任何卡通简笔画（不要小人、不要山峰风景、不要粗糙色块图标），全部使用 HTML + CSS + 精细 SVG 呈现现代平面与真实产品 UI 质感。",
			"3. 配色克制统一：黑/白/深灰中性基底 + 1 个克制的强调色；讲到命令/工具/流程时，使用高精致度的暗黑 macOS 终端窗口或现代毛玻璃卡片做演示，严格避让人物面部与底部字幕区。",
			"4. 动效干净利落（遮罩滑出、错峰入场、利落退场），80% 的时间保持画面呼吸感，不堆砌多余装饰。",
		].join("\n"),
	},
	{
		id: "apple-keynote",
		name: "Apple 极简发布会",
		summary: "大面积留白、无框动态大字排印、顺滑慢推镜头与章节转场",
		builtIn: true,
		prompt: [
			"以 Apple Keynote 发布会级别的极简美学进行特效包装：",
			"1. 以原视频画面为绝对主角，通过克制的平滑缩放推进、柔和暗角与恰到好处的背景微压暗制造电影级层次。",
			"2. 拒绝笨重边框与霓虹弹窗：优先使用无框动态大字排印（紧字距粗体标题 + 宽字距极简副标）、1px 细线分隔与干净的遮罩揭示动画。",
			"3. 仅在核心转折与金句处出现 1.5–3 秒即干净退场，整体保持极高的视觉留白与高级感。",
		].join("\n"),
	},
	{
		id: "cinema-editorial",
		name: "电影感杂志叙事",
		summary: "柔和胶片色调微调、呼吸感运镜、杂志编辑风章节标题卡",
		builtIn: true,
		prompt: [
			"以高端纪录片与杂志编辑风（Editorial Cinema）进行视觉包装：",
			"1. 结合原片色调做细腻克制的电影级调色与柔和暗角，配合呼吸感缓慢推拉运镜。",
			"2. 开场与核心章节使用精致的衬线/无衬线混排杂志风标题卡与丝滑遮罩转场，文案精炼（2–8 字）。",
			"3. 所有动效遵循快入稳停利落退的物理曲线，保持原声人声清晰，绝不遮挡人物主体。",
		].join("\n"),
	},
	{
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
	},
];

function isValidPreset(item: unknown): item is VfxStylePreset {
	if (!item || typeof item !== "object") return false;
	const rec = item as Partial<VfxStylePreset>;
	return (
		typeof rec.id === "string" &&
		rec.id.trim().length > 0 &&
		typeof rec.name === "string" &&
		rec.name.trim().length > 0 &&
		typeof rec.prompt === "string"
	);
}

export function loadVfxStylePresets(): VfxStylePreset[] {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		const allBuiltInIds = DEFAULT_VFX_STYLE_PRESETS.map((p) => p.id);
		if (!raw) {
			try {
				localStorage.setItem(SEEDED_BUILTINS_KEY, JSON.stringify(allBuiltInIds));
			} catch {
				// ignore
			}
			return DEFAULT_VFX_STYLE_PRESETS.map((p) => ({ ...p }));
		}
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return DEFAULT_VFX_STYLE_PRESETS.map((p) => ({ ...p }));
		const valid = parsed.filter(isValidPreset).map((p) => ({
			id: p.id,
			name: p.name,
			summary: typeof p.summary === "string" ? p.summary : "",
			prompt: p.prompt,
			builtIn: Boolean(p.builtIn),
		}));
		if (valid.length === 0) return DEFAULT_VFX_STYLE_PRESETS.map((p) => ({ ...p }));

		// Merge any newly added built-in presets that have never been seeded for this user
		let seededIds: string[] = [];
		try {
			const seededRaw = localStorage.getItem(SEEDED_BUILTINS_KEY);
			if (seededRaw) {
				const arr = JSON.parse(seededRaw) as unknown;
				if (Array.isArray(arr)) seededIds = arr.filter((x): x is string => typeof x === "string");
			}
		} catch {
			// ignore
		}
		const existingIds = new Set(valid.map((p) => p.id));
		const seededSet = new Set(seededIds);
		const newBuiltIns = DEFAULT_VFX_STYLE_PRESETS.filter(
			(p) => !existingIds.has(p.id) && !seededSet.has(p.id),
		).map((p) => ({ ...p }));

		if (newBuiltIns.length > 0) {
			const merged = [...newBuiltIns, ...valid];
			try {
				localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
				localStorage.setItem(
					SEEDED_BUILTINS_KEY,
					JSON.stringify(Array.from(new Set([...seededIds, ...allBuiltInIds]))),
				);
			} catch {
				// ignore
			}
			return merged;
		}
		return valid;
	} catch {
		return DEFAULT_VFX_STYLE_PRESETS.map((p) => ({ ...p }));
	}
}

export function saveVfxStylePresets(presets: VfxStylePreset[]): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(presets));
	} catch {
		// ignore storage quota errors
	}
}

export function loadSelectedVfxStylePresetId(): string | null {
	try {
		const raw = localStorage.getItem(SELECTED_KEY);
		return raw && raw.trim() ? raw : null;
	} catch {
		return null;
	}
}

export function saveSelectedVfxStylePresetId(presetId: string | null): void {
	try {
		if (!presetId) {
			localStorage.removeItem(SELECTED_KEY);
		} else {
			localStorage.setItem(SELECTED_KEY, presetId);
		}
	} catch {
		// ignore
	}
}

/**
 * Combines an optional style preset with optional user input into the final
 * packaging brief sent to the AI director.
 */
export function composeVfxPrompt(
	preset: VfxStylePreset | null,
	userInput: string,
): {
	prompt: string;
	displayMessage: string;
	freeformMode: boolean;
} {
	const trimmedUser = userInput.trim();
	const trimmedPreset = preset?.prompt.trim() ?? "";

	// No style selected -> Pure Freeform mode (zero aesthetic interference)
	if (!preset || !trimmedPreset) {
		const effective = trimmedUser || "请直接对这条视频进行特效包装。";
		return {
			prompt: effective,
			displayMessage: effective,
			freeformMode: true,
		};
	}

	// Style selected, no extra user input -> run directly with preset
	if (!trimmedUser) {
		return {
			prompt: `请按照「${preset.name}」风格对这条视频进行实时特效包装：\n\n${trimmedPreset}`,
			displayMessage: `按「${preset.name}」风格包装视频`,
			freeformMode: false,
		};
	}

	// Style selected + extra user description -> combine cleanly
	return {
		prompt: [
			`风格预设「${preset.name}」要求：`,
			trimmedPreset,
			"",
			"额外具体要求：",
			trimmedUser,
		].join("\n"),
		displayMessage: `【${preset.name}】${trimmedUser}`,
		freeformMode: false,
	};
}
