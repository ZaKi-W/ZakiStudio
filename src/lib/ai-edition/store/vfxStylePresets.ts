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

/** Keep the distillation request bounded, with current feedback last and space for both sources. */
export function collectVfxStyleFeedback(
	current: string[],
	history: string[] = [],
	includeHistory = false,
): string[] {
	const maxMessages = 20;
	const currentFeedback = current.map((message) => message.trim()).filter(Boolean);
	const historicalFeedback = includeHistory
		? history.map((message) => message.trim()).filter(Boolean)
		: [];
	const currentCount = Math.min(
		currentFeedback.length,
		Math.max(maxMessages / 2, maxMessages - historicalFeedback.length),
	);
	return [
		...historicalFeedback.slice(currentCount - maxMessages),
		...currentFeedback.slice(-currentCount),
	].map((message) => message.slice(0, 1200));
}

const STORAGE_KEY = "zakistudio.vfx.stylePresets.v1";
const SELECTED_KEY = "zakistudio.vfx.selectedStylePresetId.v1";
const SEEDED_BUILTINS_KEY = "zakistudio.vfx.seededBuiltInIds.v1";
const GLOBAL_RULES_KEY = "zakistudio.vfx.globalCommonRules.v1";

export interface VfxGlobalRulesConfig {
	enabled: boolean;
	prompt: string;
}

export const DEFAULT_VFX_GLOBAL_RULES: VfxGlobalRulesConfig = {
	enabled: true,
	prompt: [
		"1. 先确定观众需要看懂的变化或关系。原片已经表现清楚时保留原片，需要解释时用对象、动作和结果补充口播。标题、字幕和标注服务于画面，避免把每句口播重复排成一页大字。",
		"2. 真人口播默认用角落小窗，宽度约占画面 12%–18%，裁净黑边。可随内容平移、暂隐或适度放大至 28%，避让主动作和字幕。保留录屏、实操等原片中的有效信息，不将整段演示一起缩进小窗。",
		"3. 品牌、软件和实物优先使用原片或可核实的真实素材。需要辨认品牌时可用真实 Logo，讲操作时展示界面前后的变化。无法核实时用名称标识身份，另用明确的示意图解释机制，避免伪造商标、产品界面、数据或功能。",
		"4. 用构图、尺度、方向和节奏体现重点。相邻段落有共同对象时让它延续或改变状态。仅在确有强调或章节切换需要时使用文字卡，避免连续换字、重复弹入或装饰性划线。",
	].join("\n"),
};

// Exact copies of the originally shipped defaults are migration data only.
// A single change to any editable field means the user owns the whole preset.
const ORIGINAL_VFX_GLOBAL_RULES: VfxGlobalRulesConfig = {
	enabled: true,
	prompt: [
		"1. 人像小窗规范：真人出镜始终保持克制的画中画小窗形态，绝不放大至全屏或喧宾夺主。常规状态以紧凑小窗（约占画面宽度 12%–18%）置于角落，并严丝合缝裁切掉原片自带黑边；可根据口播与视觉节奏做适度缩放（最大不超过画面宽度 28%）、顺滑位移或阶段性隐退消失，全程避让核心视觉元素与底部字幕。",
		"2. 真实事物高还原规范：凡是口播中提及现实世界真实存在的品牌、软件、平台、硬件或具体物体，严禁用基础几何体（素色方块/圆球）、粗糙手绘简笔画或“纯色色块+英文单词胶囊”来敷衍指代。必须以高还原度的真实形象呈现——品牌与软件优先拉取官方矢量 Logo（如通过终端获取 Simple Icons 等真实 SVG）或还原标志性真实界面结构（顶栏、工具区、真实信息密度与交互态）；若实在无法获取真实官方图形，宁可用精致的纯文字字标，严禁手画虚构假图标冒充。",
	].join("\n"),
};

export function loadVfxGlobalRules(): VfxGlobalRulesConfig {
	try {
		const raw = localStorage.getItem(GLOBAL_RULES_KEY);
		if (!raw) return { ...DEFAULT_VFX_GLOBAL_RULES };
		const parsed = JSON.parse(raw) as Partial<VfxGlobalRulesConfig>;
		if (parsed.prompt === ORIGINAL_VFX_GLOBAL_RULES.prompt) {
			const updated = { ...DEFAULT_VFX_GLOBAL_RULES, enabled: parsed.enabled !== false };
			saveVfxGlobalRules(updated);
			return updated;
		}
		return {
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
			prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
		};
	} catch {
		return { ...DEFAULT_VFX_GLOBAL_RULES };
	}
}

export function saveVfxGlobalRules(config: VfxGlobalRulesConfig): void {
	try {
		localStorage.setItem(
			GLOBAL_RULES_KEY,
			JSON.stringify({
				enabled: Boolean(config.enabled),
				prompt: config.prompt.trim(),
			}),
		);
	} catch {
		// ignore storage quota errors
	}
}

export const DEFAULT_VFX_STYLE_PRESETS: VfxStylePreset[] = [
	{
		id: "te-isometric-diorama",
		name: "微缩 3D 沙盘 · 精密工业",
		summary: "等距工位、实体机械反馈与连续运镜",
		builtIn: true,
		prompt: [
			"【微缩 3D 沙盘】",
			"1. 核心美学采用 Teenage Engineering 式精密工业玩具质感。围绕内容设计一座能实际运转的微缩装置，让输入、处理和输出在空间里看得见。",
			"2. 暖米白哑光外壳、拉丝铝、炭黑橡胶，国际橙用于正在发生变化的部件。浅灰绿影棚底色配漫反射和接触阴影。",
			"3. 用等距视角先交代部件关系，再沿传动路径移近关键接触点。保留前后遮挡、合理尺度与支撑关系，让观众能追踪同一个物件。",
			"4. 驱动件先动，传动与负载随后响应。按压、卡扣、滑轨到位各有阻力和停顿，变化完成后让结果留在画面里。",
			"5. 按需要还原倒角、接缝、按键和线缆。展示软件时在设备屏上呈现可辨认的真实操作，镜头可推入屏幕承接下一段。",
			"6. 相邻工位共用工作台或传送路径。转场可跟随一个物件穿过装置，只有主题真正切换时才重构空间。",
			"7. 标题采用清晰无衬线字体，参数、刻度和编号用等宽字。标注贴近对应部件，避免覆盖运动路径。",
			"8. 视觉禁忌包括用悬空色块冒充实物、用空转齿轮填满画面、机械动作与解释内容无关。算力有限时优先保留装置结构和动作因果。",
		].join("\n"),
	},
	{
		id: "tech-tutorial-ui",
		name: "科技教程 · 真实 UI",
		summary: "真实操作、局部聚焦与操作结果反馈",
		builtIn: true,
		prompt: [
			"【科技教程】",
			"1. 真人原画面按公共规则安排。演示时让实际操作区占据主要空间，先交代入口和初始状态，再让观众跟上操作与结果。",
			"2. 沿真实的光标、选区、输入或拖动路径引导视线。一次突出一个操作，保留必要的窗口边界和上下文。执行后给界面变化、预览结果或错误反馈留出阅读时间。",
			"3. 沿用产品自身的字号层级和配色。用局部放大、遮罩或对比度引导注意，提示标记在完成任务后退场。界面素材不足时用清晰标明的机制示意解释输入与输出。",
			"4. 在操作区与结果区之间沿同一对象移动镜头。对比前后效果时保持位置和尺度一致，避免给每一步重新套一张窗口卡片。",
		].join("\n"),
	},
	{
		id: "apple-keynote",
		name: "Apple 极简发布会",
		summary: "大留白、产品特写与由动作带出的重点",
		builtIn: true,
		prompt: [
			"【极简发布会】",
			"1. 每段围绕一个主角和一个可见变化设计。用大面积留白和干净的明暗层次突出轮廓、材质或细节，保留变化前的参照。",
			"2. 随功能展开逐步揭示关键部位。镜头推进、局部展开或前后对照应让观众直接看到功能带来的差异，结果稳定后再出现精简的数字或短标题。",
			"3. 动态大字可在关键转折处独立成镜，字形、尺度和运动应呼应内容。让主角、轮廓或动作方向承接下一镜，避免逐句全屏排字。",
		].join("\n"),
	},
	{
		id: "cinema-editorial",
		name: "电影感杂志叙事",
		summary: "实景细节、镜头呼应与杂志式章节排印",
		builtIn: true,
		prompt: [
			"【电影感杂志叙事】",
			"1. 从原片中选一个能推进叙事的物件、动作或环境细节。建立空间后切到有信息的细部，再回到结果。根据原片光线微调色调，保留真实材质。",
			"2. 用视线、相似形状、动作方向或前景遮挡联系镜头。重要细节留出观察时间，转折处改变景别或节奏。缺少实拍证据时，明确区分示意与实景。",
			"3. 衬线标题与无衬线注释采用编辑式层级。把章节标题留给叙事转折，图注靠近对应证据。避免用通篇标题卡、套色滤镜或持续慢推代替叙事。",
		].join("\n"),
	},
	{
		id: "knowledge-cards",
		name: "知识口播可视化",
		summary: "按因果、对照和协作关系设计可追踪的动态示意",
		builtIn: true,
		prompt: [
			"【知识口播可视化】",
			"1. 按观众需要理解的问题划分段落，把相邻几句组织成一个可观察的过程。先判断原片能否说明问题，再选需要画出来的对象、关系和变化。口播时间码用于对齐动作。",
			"2. 让图形的空间关系忠于内容。并列角色可围绕共同对象同时工作，因果要看见触发和反馈，对照要共享参照，只有存在先后依赖时才用顺序连线。不要根据词条数量决定图形结构。",
			"3. 让关键对象经历可辨认的状态变化，观众可以跟着它看到起点、动作和结果。数量尽量结合尺度、累积或消耗解释，缺少依据时不补造比例。连续段落尽量沿用同一对象或空间。",
			"4. 用清晰线条、克制配色和就近短标注帮助读图。文字强调留给定义、转折和结论。检查解释段去掉大标题后，画面是否仍能表现关系或变化。若只能读到关键词，重新设计这段动作。",
		].join("\n"),
	},
	{
		id: "cursor-swarm-canvas",
		name: "Figma 多光标 · 无限画布施工",
		summary: "多枚光标随讲解分工搭建图文，镜头沿同一张画布移动。",
		builtIn: true,
		prompt: [
			"在一张连续的无限画布上保留已完成的内容。每个区域承载多个口播节拍，让光标分工画框、放素材、复制、连线和补标注，完成后停留足够的阅读时间，再平移或缩放到下一区域。避免逐句切屏。",
			"真人口播时将唯一的 video#base-video 作为 #viewport 的直接子元素，与 #world 平级，createStage 传 speaker:'#base-video' 自动避让。操作演示段 addZone 传 speaker:'demo' 全屏展示原片。纯音频时隐藏 video 并省略 speaker。保留原声。",
			"#viewport 铺满屏幕，直接子元素 #world 固定为当前剪辑的逻辑基准宽高。各区域在 #world 内绝对定位。按元素用途选择 data-swarm='rect|media|text|line|master|duplicate|skip' 中的一种，data-peak 填动作峰值的绝对秒数。",
			"在 DOM 就绪后同步注册所有不重叠的独立区域。每个区域用一个无背景的容器，内部图文分层，文字为纯文本叶节点。用分镜 peakSec 指定关键内容的 data-peak，复制项与母版连续同级。画布内使用母带像素尺寸，不用 vw/vh、CSS 过渡或自行修改施工元素。下例按实际内容替换。",
			"按口播时长安排镜头，每个区域用 cameraTransitionSec 控制进入时长。需要回访或片尾总览时调用 stage.addCameraKeyframe(绝对秒数,{x:世界中心X,y:世界中心Y,zoom:缩放值,transitionSec:0.8})。默认带施工音效，需要静音可传 sound:false，音量用 soundVolume 控制。",
			"const stage=ZakiVFX.cursorSwarm.createStage({viewport:'#viewport',canvas:'#world',theme:'paper'});",
			"stage.addZone({id:'a',target:'#a',start:0,duration:5,agents:5,cameraZoom:1});",
			"ZakiVFX.onFrame(t=>stage.render(t));",
		].join("\n"),
	},
	{
		id: "metal-3d-keynote",
		name: "Apple Metal 3D · 影棚金属光影",
		summary: "暗影棚物理材质与 3D 实体翻转高光，支持本地 Metal 硬件加速与优雅降级。",
		builtIn: true,
		prompt: [
			"【Apple Metal 3D · 影棚金属光影】",
			"1. 策划与制作前先执行 `node input/metal-stage.mjs --check` 探测本机 Metal GPU、编码器与可用载体（glass-card / iphone / macbook / ai-chip / book-cover）及运镜（flip-reveal / macro-pullback / orbit-hero / float-tilt / push-into-screen）。",
			"2. 若 Metal 可用，在开篇定调、核心产品/数据揭示与终极对比等 2–4 个高光段，按内容选择最匹配的 3D 载体：先在 work/ 准备清晰的高清 PNG 表面贴图，再调用 `node input/metal-stage.mjs` 渲染 60fps MP4 到 output/assets/（草稿 4–8 采样，常规 16 采样，高质量 32–64 采样），并保留相邻 .meta.json 归档记录。",
			"3. 在 output/scene.html 中用 `ZakiVFX.registerMediaVideo(videoEl, { startSec, endSec, loop: false })` 精确绑定每个 3D 渲染视频，确保预览拖动与离屏逐帧导出帧级同步，不出现黑屏、错帧或重复音轨。",
			"4. 非 3D 段落保持同色系暗影棚（#0D0E12）与极简高对比排印，通过 push-into-screen 或暗场交叉淡化与真实录屏/主画布无缝衔接；若当前平台不支持 Metal，自动改用同色系高光 CSS 3D / WebGL 金属卡片方案，并在说明中标注降级。",
		].join("\n"),
	},
];

const ORIGINAL_VFX_STYLE_PRESETS: VfxStylePreset[] = [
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
		let upgraded = false;
		const migrated = parsed.map((p: unknown) => {
			if (!isValidPreset(p) || p.builtIn !== true) return p;
			const original = ORIGINAL_VFX_STYLE_PRESETS.find((entry) => entry.id === p.id);
			const latest = DEFAULT_VFX_STYLE_PRESETS.find((entry) => entry.id === p.id);
			if (
				original &&
				latest &&
				p.name === original.name &&
				p.summary === original.summary &&
				p.prompt === original.prompt
			) {
				upgraded = true;
				return { ...p, ...latest };
			}
			return p;
		});
		const valid = migrated.filter(isValidPreset).map((p) => ({
			id: p.id,
			name: p.name,
			summary: typeof p.summary === "string" ? p.summary : "",
			prompt: p.prompt,
			builtIn: p.builtIn === true,
		}));
		if (valid.length === 0) {
			return parsed.length === 0 ? [] : DEFAULT_VFX_STYLE_PRESETS.map((p) => ({ ...p }));
		}

		// Merge any newly added built-in presets that have never been seeded for this user
		// Older stores may lack a seed marker. Absence of an original preset in
		// an existing collection can mean the user explicitly deleted it.
		let seededIds = ORIGINAL_VFX_STYLE_PRESETS.map((p) => p.id);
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

		if (newBuiltIns.length > 0 || upgraded) {
			const merged = [...newBuiltIns, ...valid];
			try {
				// Leave unknown records and custom metadata untouched during automatic upgrades.
				localStorage.setItem(STORAGE_KEY, JSON.stringify([...newBuiltIns, ...migrated]));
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
 * Combines optional global common rules, an optional style preset, and optional
 * user input into the final packaging brief sent to the AI director.
 */
export function composeVfxPrompt(
	preset: VfxStylePreset | null,
	userInput: string,
	globalRules?: string,
): {
	prompt: string;
	displayMessage: string;
	freeformMode: boolean;
} {
	const trimmedUser = userInput.trim();
	const trimmedPreset = preset?.prompt.trim() ?? "";
	const trimmedGlobal = (globalRules ?? "").trim();

	// No style and no global rules -> Pure Freeform mode (zero aesthetic interference)
	if ((!preset || !trimmedPreset) && !trimmedGlobal) {
		const effective = trimmedUser || "请直接对这条视频进行特效包装。";
		return {
			prompt: effective,
			displayMessage: effective,
			freeformMode: true,
		};
	}

	const sections: string[] = [];
	if (trimmedGlobal) {
		sections.push("【全局公共规则（跨视频偏好）】", trimmedGlobal);
	}
	if (preset && trimmedPreset) {
		if (sections.length > 0) sections.push("");
		sections.push(`【当前风格「${preset.name}」专属规则】`, trimmedPreset);
	}
	if (trimmedUser || (trimmedPreset && trimmedGlobal)) {
		sections.push(
			"",
			"创作要求冲突时，按本条视频的明确要求、全局公共规则、风格预设的顺序取舍。只覆盖冲突部分，保留其余要求。始终遵守宿主的技术约定。",
		);
	}
	if (trimmedUser) {
		sections.push("");
		sections.push("【本条视频额外具体要求】", trimmedUser);
	} else if (!preset || !trimmedPreset) {
		sections.push("", "请基于以上全局公共规则，对这条视频进行实时特效包装。");
	}

	const displayMessage =
		preset && trimmedPreset
			? trimmedUser
				? `【${preset.name}】${trimmedUser}`
				: `按「${preset.name}」风格包装视频`
			: trimmedUser || "按全局公共规则包装视频";

	return {
		prompt: sections.join("\n"),
		displayMessage,
		freeformMode: false,
	};
}
