import {
	AlertTriangle,
	CheckCircle2,
	Download,
	Film,
	FolderOpen,
	Loader2,
	Lock,
	Pause,
	Play,
	RefreshCw,
	RotateCcw,
	Send,
	Settings,
	Sparkles,
	Square,
	Trash2,
	Volume2,
	VolumeX,
	Wand2,
	XCircle,
	Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { toFileUrl } from "@/components/video-editor/projectPersistence";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { nativeBridgeClient } from "@/native";
import type {
	AiEditionVfxEngineId,
	AiEditionVfxEvent,
	AiEditionVfxProjectState,
	AiEditionVfxToolLogEntry,
} from "@/native/contracts";
import styles from "./VfxPackagingStage.module.css";

interface VfxPackagingStageProps {
	onOpenProviderSettings: () => void;
}

const DIRECTOR_PRESETS = [
	{
		id: "pure-freeform",
		title: "直接让 AI 自由包装（零提示词干涉）",
		desc: "不加任何审美约束与风格指导，完全由 AI 凭自身审美理解视频并自由发挥。",
		prompt: "请直接对这条视频进行特效包装。",
		freeform: true,
	},
	{
		id: "keynote",
		title: "Apple Keynote 极简高级包装",
		desc: "实时预览 · 克制留白、高级动态排版、平滑镜头推拉与章节转场，改完秒看。",
		prompt:
			"请为这条视频制作 Apple Keynote 风格的实时特效包装：先看关键帧理解色调与构图，结合口播字幕规划章节片头、金句动态排版、重点画面平滑推拉聚焦与细腻转场，克制高级。",
		freeform: false,
	},
	{
		id: "cinema-story",
		title: "电影感叙事与转场精修",
		desc: "实时预览 · 胶片色调微调、呼吸感慢推运镜、杂志编辑风标题卡与丝滑转场。",
		prompt:
			"请为这条视频制作电影感实时特效包装：先看帧分析色彩与情绪，加入克制的电影级调色与暗角、呼吸感镜头运镜、杂志编辑风开场与章节标题卡、顺滑遮罩转场。",
		freeform: false,
	},
	{
		id: "knowledge",
		title: "知识口播信息可视化包装",
		desc: "实时预览 · 提炼核心观点做动态卡片、关键词高亮弹出、避让人物主体与字幕区。",
		prompt:
			"请为这条知识口播视频制作实时信息可视化包装：先看关键帧确认人物站位与安全区，根据 transcript.json 提炼核心观点，制作清晰美观的信息卡片、要点列表与高亮提示，严格避让人物面部。",
		freeform: false,
	},
] as const;

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(sec: number): string {
	if (!Number.isFinite(sec) || sec < 0) return "0:00";
	const mins = Math.floor(sec / 60);
	const rem = Math.floor(sec % 60);
	return `${mins}:${String(rem).padStart(2, "0")}`;
}

export function VfxPackagingStage({ onOpenProviderSettings }: VfxPackagingStageProps) {
	const document = useProjectStore((s) => s.document);
	const projectId = useProjectStore((s) => s.projectId);
	const llmSnapshot = useLlmStore((s) => s.snapshot);
	const refreshLlm = useLlmStore((s) => s.refresh);

	const [vfxState, setVfxState] = useState<AiEditionVfxProjectState | null>(null);
	const [loadingState, setLoadingState] = useState(false);
	const [baking, setBaking] = useState(false);
	const [running, setRunning] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [exportPercent, setExportPercent] = useState<number>(0);
	const [stageLabel, setStageLabel] = useState<string>("");
	const [liveThinking, setLiveThinking] = useState("");
	const [liveText, setLiveText] = useState("");
	const [liveTools, setLiveTools] = useState<
		Array<AiEditionVfxToolLogEntry & { pending?: boolean }>
	>([]);
	const [prompt, setPrompt] = useState("");
	const [freeformMode, setFreeformMode] = useState(true);
	const [engine, setEngine] = useState<AiEditionVfxEngineId>("antigravity-cli");
	const [model, setModel] = useState<string>("gemini-4-neon-medium");
	const [modelsByEngine, setModelsByEngine] = useState<Record<string, string[]>>({});
	const [previewSource, setPreviewSource] = useState<"packaged" | "base">("packaged");

	// Real-time scene iframe playback state
	const [scenePlaying, setScenePlaying] = useState(false);
	const [sceneMuted, setSceneMuted] = useState(false);
	const [sceneTime, setSceneTime] = useState(0);
	const [sceneDuration, setSceneDuration] = useState(0);

	const videoRef = useRef<HTMLVideoElement | null>(null);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const streamRef = useRef<HTMLDivElement | null>(null);
	const pendingSeekRef = useRef<number | null>(null);

	const agyConnected = Boolean(llmSnapshot?.connectedProviders.includes("antigravity-cli"));
	const codexConnected = Boolean(llmSnapshot?.connectedProviders.includes("codex-cli"));
	const hasClips = (document?.timeline.clips.length ?? 0) > 0;

	const sendToScene = useCallback((payload: Record<string, unknown>) => {
		try {
			iframeRef.current?.contentWindow?.postMessage({ target: "zaki-vfx-scene", ...payload }, "*");
		} catch {
			// ignore
		}
	}, []);

	const loadState = useCallback(async () => {
		if (!projectId || !document) return;
		setLoadingState(true);
		try {
			const next = await nativeBridgeClient.aiEdition.vfxGetState(projectId, document);
			setVfxState(next);
			setRunning(next.running);
			if (next.engine) setEngine(next.engine);
			if (next.model) setModel(next.model);
			if (next.baseCut?.durationSec) setSceneDuration(next.baseCut.durationSec);
			if (next.versions.length > 0) {
				setPreviewSource("packaged");
			} else if (next.baseCut) {
				setPreviewSource("base");
			}
		} catch (err) {
			console.error("Failed to load VFX state:", err);
		} finally {
			setLoadingState(false);
		}
	}, [projectId, document]);

	useEffect(() => {
		void loadState();
	}, [loadState]);

	useEffect(() => {
		void refreshLlm();
	}, [refreshLlm]);

	useEffect(() => {
		if (!llmSnapshot) return;
		if (!agyConnected && codexConnected && engine === "antigravity-cli") {
			setEngine("codex-cli");
		}
	}, [llmSnapshot, agyConnected, codexConnected, engine]);

	useEffect(() => {
		let cancelled = false;
		const loadModels = async () => {
			if (modelsByEngine[engine]?.length) return;
			try {
				const res = await nativeBridgeClient.aiEdition.llmListProviderModels(engine);
				if (!cancelled && res.models.length > 0) {
					setModelsByEngine((prev) => ({ ...prev, [engine]: res.models }));
					setModel((current) => {
						if (current && res.models.includes(current)) return current;
						if (engine === "antigravity-cli" && res.models.includes("gemini-4-neon-medium")) {
							return "gemini-4-neon-medium";
						}
						return res.models[0] ?? current;
					});
				}
			} catch {
				// Keep fallback model value
			}
		};
		void loadModels();
		return () => {
			cancelled = true;
		};
	}, [engine, modelsByEngine]);

	// Listen for real-time iframe playback messages from `scene-runtime.js`
	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const data = event.data;
			if (!data || data.source !== "zaki-vfx-scene") return;
			if (data.type === "ready" || data.type === "mounted") {
				if (typeof data.duration === "number" && data.duration > 0) {
					setSceneDuration(data.duration);
				}
				if (pendingSeekRef.current !== null) {
					sendToScene({ type: "seek", time: pendingSeekRef.current });
					setSceneTime(pendingSeekRef.current);
					pendingSeekRef.current = null;
				}
			} else if (data.type === "time") {
				if (typeof data.currentTime === "number") setSceneTime(data.currentTime);
				if (typeof data.duration === "number" && data.duration > 0) {
					setSceneDuration(data.duration);
				}
			} else if (data.type === "playstate") {
				setScenePlaying(Boolean(data.playing));
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [sendToScene]);

	// Subscribe to real-time VFX streaming events from main process
	useEffect(() => {
		const bridge = window.electronAPI;
		if (!bridge?.onAiEditionVfxEvent || !projectId) return;
		return bridge.onAiEditionVfxEvent((evt: AiEditionVfxEvent) => {
			if (evt.projectId !== projectId) return;
			switch (evt.kind) {
				case "stage":
					setStageLabel(evt.message);
					break;
				case "exportProgress":
					setExportPercent(evt.percent);
					break;
				case "thinking":
					setLiveThinking((prev) => prev + evt.delta);
					break;
				case "text":
					setLiveText((prev) => prev + evt.delta);
					break;
				case "toolStart":
					setLiveTools((prev) => [
						...prev,
						{ name: evt.name, ok: true, summary: "执行中…", pending: true },
					]);
					break;
				case "toolEnd":
					setLiveTools((prev) => {
						const next = [...prev];
						const idx = next.findIndex((item) => item.name === evt.name && item.pending);
						if (idx >= 0) {
							next[idx] = { name: evt.name, ok: evt.ok, summary: evt.summary, pending: false };
						} else {
							next.push({ name: evt.name, ok: evt.ok, summary: evt.summary, pending: false });
						}
						return next;
					});
					break;
				case "error":
					setStageLabel(`出错：${evt.message}`);
					break;
			}
		});
	}, [projectId]);

	const scrollSignal = `${vfxState?.messages.length ?? 0}:${liveText.length}:${liveThinking.length}:${liveTools.length}`;
	useEffect(() => {
		const el = streamRef.current;
		if (!el || !scrollSignal) return;
		el.scrollTop = el.scrollHeight;
	}, [scrollSignal]);

	const activeVersion = useMemo(() => {
		if (!vfxState) return null;
		return (
			vfxState.versions.find((v) => v.id === vfxState.activeVersionId) ??
			vfxState.versions.at(-1) ??
			null
		);
	}, [vfxState]);

	const isLiveScenePreview =
		previewSource === "packaged" && activeVersion?.kind === "scene" && Boolean(vfxState?.baseCut);

	const liveSceneUrl = useMemo(() => {
		if (!isLiveScenePreview || !activeVersion || !vfxState?.baseCut) return null;
		const baseUrl = toFileUrl(activeVersion.filePath);
		const params = new URLSearchParams({
			video: toFileUrl(vfxState.baseCut.filePath),
			mode: "preview",
			duration: String(vfxState.baseCut.durationSec || 0),
			width: String(vfxState.baseCut.width || 1920),
			height: String(vfxState.baseCut.height || 1080),
			v: activeVersion.id,
		});
		return `${baseUrl}?${params.toString()}`;
	}, [isLiveScenePreview, activeVersion, vfxState?.baseCut]);

	const activeVideoUrl = useMemo(() => {
		if (previewSource === "packaged" && activeVersion && activeVersion.kind === "video") {
			return `${toFileUrl(activeVersion.filePath)}?v=${encodeURIComponent(activeVersion.id)}`;
		}
		if (vfxState?.baseCut) {
			return `${toFileUrl(vfxState.baseCut.filePath)}?b=${encodeURIComponent(vfxState.baseCut.bakedAt)}`;
		}
		return null;
	}, [previewSource, activeVersion, vfxState?.baseCut]);

	const switchPreviewSource = useCallback(
		(next: "packaged" | "base") => {
			if (isLiveScenePreview) {
				pendingSeekRef.current = sceneTime;
				sendToScene({ type: "pause" });
				setScenePlaying(false);
			} else if (videoRef.current) {
				pendingSeekRef.current = videoRef.current.currentTime;
			}
			setPreviewSource(next);
		},
		[isLiveScenePreview, sceneTime, sendToScene],
	);

	const handlePrepareBaseCut = useCallback(
		async (force = false) => {
			if (!projectId || !document || !hasClips) {
				toast.error("请先在「剪辑」阶段放置并完成至少一个视频片段。");
				return;
			}
			setBaking(true);
			setStageLabel("正在锁定并生成只读剪辑母带…");
			try {
				const next = await nativeBridgeClient.aiEdition.vfxPrepareBaseCut(
					projectId,
					document,
					force,
				);
				setVfxState(next);
				if (next.versions.length === 0) setPreviewSource("base");
				toast.success("只读剪辑母带已就绪，原剪辑已受保护。");
			} catch (err) {
				toast.error(err instanceof Error ? err.message : "生成剪辑母带失败");
			} finally {
				setBaking(false);
				setStageLabel("");
			}
		},
		[projectId, document, hasClips],
	);

	const handleRunPackaging = useCallback(
		async (overridePrompt?: string, overrideFreeform?: boolean) => {
			const effectiveFreeform = overrideFreeform ?? freeformMode;
			const rawText = (overridePrompt ?? prompt).trim();
			const text = rawText || (effectiveFreeform ? "请直接对这条视频进行特效包装。" : "");
			if (!text || !projectId || !document || running) return;
			if (!hasClips) {
				toast.error("当前时间轴为空，请先在「剪辑」阶段完成基础剪辑。");
				return;
			}

			setRunning(true);
			setLiveThinking("");
			setLiveText("");
			setLiveTools([]);
			setStageLabel(
				effectiveFreeform ? "正在以纯自由模式启动 AI 包装…" : "正在启动 AI 特效包装导演…",
			);
			if (!overridePrompt) setPrompt("");

			try {
				const res = await nativeBridgeClient.aiEdition.vfxRun({
					projectId,
					document,
					prompt: text,
					engine,
					model: model || undefined,
					freeformMode: effectiveFreeform,
				});
				setVfxState(res.state);
				if (res.version) {
					setScenePlaying(false);
					setSceneTime(0);
					setPreviewSource("packaged");
					toast.success(
						res.version.kind === "scene"
							? `实时特效 ${res.version.label} 已生成，可立即播放预览！`
							: `AI 特效包装 ${res.version.label} 已生成！`,
					);
				} else if (!res.success && res.error) {
					toast.error(res.error);
				}
			} catch (err) {
				toast.error(err instanceof Error ? err.message : "AI 特效包装执行失败");
			} finally {
				setRunning(false);
				setStageLabel("");
				setLiveThinking("");
				setLiveText("");
				setLiveTools([]);
			}
		},
		[prompt, freeformMode, projectId, document, running, hasClips, engine, model],
	);

	const handleCancel = useCallback(async () => {
		if (!projectId) return;
		await nativeBridgeClient.aiEdition.vfxCancel(projectId);
		toast.info("已中止当前 AI 特效包装任务");
	}, [projectId]);

	const handleSelectVersion = useCallback(
		async (versionId: string) => {
			if (!projectId || !document) return;
			if (isLiveScenePreview) {
				pendingSeekRef.current = sceneTime;
				sendToScene({ type: "pause" });
				setScenePlaying(false);
			} else if (videoRef.current) {
				pendingSeekRef.current = videoRef.current.currentTime;
			}
			const next = await nativeBridgeClient.aiEdition.vfxSelectVersion(
				projectId,
				document,
				versionId,
			);
			setVfxState(next);
			setPreviewSource("packaged");
		},
		[projectId, document, isLiveScenePreview, sceneTime, sendToScene],
	);

	const handleDeleteVersion = useCallback(
		async (versionId: string) => {
			if (!projectId || !document) return;
			const next = await nativeBridgeClient.aiEdition.vfxDeleteVersion(
				projectId,
				document,
				versionId,
			);
			setVfxState(next);
			if (next.versions.length === 0) setPreviewSource("base");
			toast.success("已删除该包装版本");
		},
		[projectId, document],
	);

	const handleResetSession = useCallback(async () => {
		if (!projectId || !document || running) return;
		const next = await nativeBridgeClient.aiEdition.vfxResetSession(projectId, document);
		setVfxState(next);
		toast.success("已开启新的 AI 特效包装对话（历史版本已保留）");
	}, [projectId, document, running]);

	const handleExportPackaged = useCallback(async () => {
		if (!projectId || !activeVersion || exporting) return;
		const baseTitle = (document?.project.title || "ZakiStudio").replace(/[\\/:*?"<>|]/g, "_");
		setExporting(true);
		setExportPercent(0);
		try {
			const res = await nativeBridgeClient.aiEdition.vfxExportVersion(
				projectId,
				activeVersion.id,
				`${baseTitle}_${activeVersion.label}_vfx.mp4`,
			);
			if (res.canceled) {
				toast.info("已停止导出渲染");
				return;
			}
			if (res.success && res.outputPath) {
				toast.success(`特效成片已导出：${res.outputPath}`);
			} else {
				toast.error(res.error || "导出失败");
			}
		} catch (err) {
			toast.error(err instanceof Error ? err.message : "导出失败");
		} finally {
			setExporting(false);
			setExportPercent(0);
			setStageLabel("");
		}
	}, [projectId, activeVersion, exporting, document?.project.title]);

	const handleCancelExport = useCallback(async () => {
		if (!projectId) return;
		await nativeBridgeClient.aiEdition.vfxCancelExport(projectId);
	}, [projectId]);

	const handleOpenWorkspace = useCallback(async () => {
		if (!projectId) return;
		await nativeBridgeClient.aiEdition.vfxOpenWorkspace(projectId);
	}, [projectId]);

	const availableModels = modelsByEngine[engine] ?? (model ? [model] : []);
	const engineConnected = engine === "antigravity-cli" ? agyConnected : codexConnected;
	const aspectRatio =
		vfxState?.baseCut && vfxState.baseCut.width > 0 && vfxState.baseCut.height > 0
			? `${vfxState.baseCut.width} / ${vfxState.baseCut.height}`
			: "16 / 9";

	return (
		<div className={styles.root}>
			{/* ─── LEFT: AI VFX DIRECTOR CONSOLE ─── */}
			<aside className={styles.directorCol}>
				<div className={styles.directorHeader}>
					<div className={styles.titleRow}>
						<div className={styles.titleGroup}>
							<span className={styles.titleIcon}>
								<Wand2 size={15} />
							</span>
							<h2 className={styles.title}>AI 特效包装导演</h2>
						</div>
						<span
							className={styles.lockPill}
							title="特效包装运行在完全隔离的工作区中，原始剪辑工程与时间轴100%只读受保护"
						>
							<Lock size={11} />
							剪辑底座已锁保护
						</span>
					</div>

					<div className={styles.engineRow}>
						<select
							className={styles.select}
							aria-label="AI 包装引擎"
							value={engine}
							disabled={running}
							onChange={(e) => setEngine(e.target.value as AiEditionVfxEngineId)}
						>
							<option value="antigravity-cli">Antigravity {agyConnected ? "●" : "○"}</option>
							<option value="codex-cli">Codex CLI {codexConnected ? "●" : "○"}</option>
						</select>

						<select
							className={styles.select}
							aria-label="模型选择"
							value={model}
							disabled={running || availableModels.length === 0}
							onChange={(e) => setModel(e.target.value)}
						>
							{availableModels.length === 0 ? (
								<option value="">默认模型</option>
							) : (
								availableModels.map((m) => (
									<option key={m} value={m}>
										{m}
									</option>
								))
							)}
						</select>

						<button
							type="button"
							className={styles.smallBtn}
							title="配置 AI 引擎"
							onClick={onOpenProviderSettings}
						>
							<Settings size={13} />
						</button>
					</div>

					{!engineConnected ? (
						<div className={styles.staleBanner}>
							<span>
								{engine === "antigravity-cli"
									? "未检测到已登录的 Antigravity CLI (agy)"
									: "未检测到已登录的 Codex CLI"}
							</span>
							<button type="button" className={styles.smallBtn} onClick={onOpenProviderSettings}>
								去配置
							</button>
						</div>
					) : null}

					{vfxState?.baseCutStale && hasClips ? (
						<div className={styles.staleBanner}>
							<span className={styles.baseCutMeta}>
								<AlertTriangle size={13} />
								{vfxState.baseCut ? "检测到剪辑已更新，建议同步母带" : "尚未生成只读剪辑母带"}
							</span>
							<button
								type="button"
								className={styles.smallBtn}
								disabled={baking || running}
								onClick={() => void handlePrepareBaseCut(true)}
							>
								<RefreshCw size={12} className={baking ? "animate-spin" : undefined} />
								{vfxState.baseCut ? "同步母带" : "锁定母带"}
							</button>
						</div>
					) : vfxState?.baseCut ? (
						<div className={styles.baseCutBanner}>
							<span className={styles.baseCutMeta}>
								<CheckCircle2 size={13} color="#34d399" />
								剪辑母带已同步 · {vfxState.baseCut.width}×{vfxState.baseCut.height} ·{" "}
								{formatDuration(vfxState.baseCut.durationSec)}
							</span>
							<button
								type="button"
								className={styles.smallBtn}
								disabled={baking || running}
								title="重新烘焙只读剪辑母带"
								onClick={() => void handlePrepareBaseCut(true)}
							>
								<RefreshCw size={11} className={baking ? "animate-spin" : undefined} />
							</button>
						</div>
					) : null}
				</div>

				{/* Stream / Messages */}
				<div ref={streamRef} className={styles.stream}>
					{!vfxState || vfxState.messages.length === 0 ? (
						<div className={styles.emptyBrief}>
							<p className={styles.emptyIntro}>
								<strong>实时特效预览，改完秒看</strong>：AI 写完特效代码后无需等待 FFmpeg
								编码，右侧直接实时播放对比；全部调满意后点「导出特效成片」才一次性渲染 MP4，且
								<strong>绝不影响原剪辑</strong>。
							</p>
							<div className={styles.presetGrid}>
								{DIRECTOR_PRESETS.map((preset) => (
									<button
										key={preset.id}
										type="button"
										className={styles.presetCard}
										disabled={running || !hasClips}
										onClick={() => {
											setFreeformMode(preset.freeform);
											void handleRunPackaging(preset.prompt, preset.freeform);
										}}
									>
										<span className={styles.presetTitle}>
											<Sparkles size={13} color="var(--accent)" />
											{preset.title}
										</span>
										<span className={styles.presetDesc}>{preset.desc}</span>
									</button>
								))}
							</div>
						</div>
					) : (
						vfxState.messages.map((msg) =>
							msg.role === "user" ? (
								<div key={msg.id} className={styles.msgUser}>
									{msg.content}
								</div>
							) : (
								<div key={msg.id} className={styles.msgAssistant}>
									<div className={styles.msgMeta}>
										<span>
											{msg.engine === "codex-cli" ? "Codex" : "Antigravity"}
											{msg.model ? ` · ${msg.model}` : ""}
										</span>
										<span>
											{msg.versionId ? "已产出实时版本" : ""}
											{msg.durationMs ? ` · ${(msg.durationMs / 1000).toFixed(1)}s` : ""}
										</span>
									</div>

									{msg.thinking ? (
										<details className={styles.thinkingBox}>
											<summary>导演思考过程</summary>
											<pre className={styles.thinkingPre}>{msg.thinking}</pre>
										</details>
									) : null}

									{msg.toolCalls && msg.toolCalls.length > 0 ? (
										<div className={styles.toolList}>
											{msg.toolCalls.slice(-10).map((tc, idx) => (
												<div key={`${msg.id}-t-${idx}`} className={styles.toolItem}>
													{tc.ok ? (
														<CheckCircle2 size={11} color="#34d399" />
													) : (
														<XCircle size={11} color="#f87171" />
													)}
													<span>{tc.name}</span>
													{tc.summary ? (
														<span className={styles.toolSummary}>— {tc.summary}</span>
													) : null}
												</div>
											))}
										</div>
									) : null}

									<div className={styles.msgBody}>{msg.content}</div>

									{msg.error ? <div className={styles.msgError}>{msg.error}</div> : null}
								</div>
							),
						)
					)}

					{running ? (
						<div className={styles.msgAssistant}>
							<div className={styles.liveBanner}>
								<Loader2 size={14} className="animate-spin" />
								<span>{stageLabel || "AI 正在编写实时特效包装…"}</span>
							</div>

							{liveThinking ? (
								<details className={styles.thinkingBox} open>
									<summary>实时思考中…</summary>
									<pre className={styles.thinkingPre}>{liveThinking}</pre>
								</details>
							) : null}

							{liveTools.length > 0 ? (
								<div className={styles.toolList}>
									{liveTools.slice(-8).map((tc, idx) => (
										<div key={`live-t-${idx}`} className={styles.toolItem}>
											{tc.pending ? (
												<Loader2 size={11} className="animate-spin" />
											) : tc.ok ? (
												<CheckCircle2 size={11} color="#34d399" />
											) : (
												<XCircle size={11} color="#f87171" />
											)}
											<span>{tc.name}</span>
											{tc.summary ? (
												<span className={styles.toolSummary}>— {tc.summary}</span>
											) : null}
										</div>
									))}
								</div>
							) : null}

							{liveText ? <div className={styles.msgBody}>{liveText}</div> : null}
						</div>
					) : null}
				</div>

				{/* Composer */}
				<div className={styles.composer}>
					<textarea
						className={styles.textarea}
						placeholder={
							vfxState?.messages.length
								? "继续微调特效（写完立刻实时预览，例如：第 5 秒标题放大一点、换成冷蓝科技光效）…"
								: "描述你想要的特效包装风格、运镜、动效或转场（实时预览，满意后再导出）…"
						}
						value={prompt}
						disabled={running}
						onChange={(e) => setPrompt(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								void handleRunPackaging();
							}
						}}
					/>
					<div className={styles.composerFooter}>
						<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
							<button
								type="button"
								className={styles.smallBtn}
								disabled={running || !vfxState?.messages.length}
								title="清空对话并开启新导演会话（历史包装版本会保留）"
								onClick={() => void handleResetSession()}
							>
								<RotateCcw size={12} />
								新对话
							</button>
							<label
								style={{
									display: "inline-flex",
									alignItems: "center",
									gap: 5,
									fontSize: 11.5,
									color: freeformMode ? "var(--accent)" : "var(--muted)",
									cursor: "pointer",
									userSelect: "none",
								}}
								title="开启后不注入任何审美或风格提示词，100% 释放 AI 自身原生审美与创造力"
							>
								<input
									type="checkbox"
									checked={freeformMode}
									disabled={running}
									onChange={(e) => setFreeformMode(e.target.checked)}
								/>
								零提示词干涉
							</label>
						</div>

						{running ? (
							<button
								type="button"
								className={styles.dangerBtn}
								onClick={() => void handleCancel()}
							>
								<Square size={12} />
								停止制作
							</button>
						) : (
							<button
								type="button"
								className={styles.primaryBtn}
								disabled={(!prompt.trim() && !freeformMode) || !hasClips}
								onClick={() => void handleRunPackaging()}
							>
								<Send size={12} />
								{vfxState?.messages.length
									? "继续精修"
									: freeformMode && !prompt.trim()
										? "一键自由包装"
										: "开始 AI 包装"}
							</button>
						)}
					</div>
				</div>
			</aside>

			{/* ─── RIGHT: REAL-TIME PREVIEW & VERSION STAGE ─── */}
			<main className={styles.stageCol}>
				<div className={styles.stageToolbar}>
					<div className={styles.compareToggle}>
						<button
							type="button"
							className={`${styles.compareBtn}${previewSource === "packaged" ? ` ${styles.compareBtnActive}` : ""}`}
							disabled={!activeVersion}
							onClick={() => switchPreviewSource("packaged")}
						>
							<Sparkles size={13} />
							AI 特效包装版{activeVersion ? ` (${activeVersion.label})` : ""}
						</button>
						<button
							type="button"
							className={`${styles.compareBtn}${previewSource === "base" ? ` ${styles.compareBtnActive}` : ""}`}
							disabled={!vfxState?.baseCut}
							onClick={() => switchPreviewSource("base")}
						>
							<Film size={13} />
							原剪辑底座
						</button>
					</div>

					<div className={styles.stageActions}>
						<button
							type="button"
							className={styles.smallBtn}
							disabled={!projectId}
							title="在系统中打开 AI 特效包装工作区目录，查看全部脚本与资产"
							onClick={() => void handleOpenWorkspace()}
						>
							<FolderOpen size={13} />
							工作区
						</button>
						{exporting ? (
							<button
								type="button"
								className={styles.dangerBtn}
								onClick={() => void handleCancelExport()}
							>
								<Square size={12} />
								停止导出 ({exportPercent}%)
							</button>
						) : (
							<button
								type="button"
								className={styles.primaryBtn}
								disabled={!activeVersion || running}
								onClick={() => void handleExportPackaged()}
							>
								<Download size={13} />
								导出特效成片
							</button>
						)}
					</div>
				</div>

				<div className={styles.videoWrap}>
					{isLiveScenePreview && liveSceneUrl ? (
						<>
							<div className={styles.sceneFrameWrap}>
								<iframe
									ref={iframeRef}
									key={liveSceneUrl}
									src={liveSceneUrl}
									title="AI 实时特效预览"
									className={styles.sceneIframe}
									style={{ aspectRatio }}
									allow="autoplay"
								/>
							</div>

							<div className={styles.transportBar}>
								<button
									type="button"
									className={styles.transportBtn}
									aria-label={scenePlaying ? "暂停" : "播放"}
									onClick={() => {
										const next = !scenePlaying;
										setScenePlaying(next);
										sendToScene({ type: next ? "play" : "pause" });
									}}
								>
									{scenePlaying ? <Pause size={13} /> : <Play size={13} />}
								</button>

								<input
									type="range"
									className={styles.scrubber}
									min={0}
									max={Math.max(0.1, sceneDuration || vfxState?.baseCut?.durationSec || 1)}
									step={0.03}
									value={Math.min(sceneTime, sceneDuration || vfxState?.baseCut?.durationSec || 1)}
									onChange={(e) => {
										const nextT = Number(e.target.value);
										setSceneTime(nextT);
										sendToScene({ type: "seek", time: nextT });
									}}
								/>

								<span className={styles.timeReadout}>
									{formatDuration(sceneTime)} /{" "}
									{formatDuration(sceneDuration || vfxState?.baseCut?.durationSec || 0)}
								</span>

								<button
									type="button"
									className={styles.transportBtn}
									aria-label={sceneMuted ? "取消静音" : "静音"}
									onClick={() => {
										const next = !sceneMuted;
										setSceneMuted(next);
										sendToScene({ type: "setMuted", muted: next });
									}}
								>
									{sceneMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
								</button>
							</div>

							<div className={styles.videoBadgeBar}>
								<span className={styles.liveTag}>
									<Zap size={10} />
									实时预览（未渲染 MP4）
								</span>
								<span>·</span>
								<span>{activeVersion?.label}</span>
								<span>·</span>
								<span>{activeVersion?.model}</span>
								<span>·</span>
								<span>导出时自动按原画质逐帧合成</span>
							</div>
						</>
					) : activeVideoUrl ? (
						<>
							<video
								ref={videoRef}
								key={activeVideoUrl}
								src={activeVideoUrl}
								controls
								playsInline
								className={styles.videoPlayer}
								onLoadedMetadata={() => {
									if (pendingSeekRef.current !== null && videoRef.current) {
										videoRef.current.currentTime = Math.min(
											pendingSeekRef.current,
											videoRef.current.duration || pendingSeekRef.current,
										);
										pendingSeekRef.current = null;
									}
								}}
							/>
							<div className={styles.videoBadgeBar}>
								{previewSource === "packaged" && activeVersion ? (
									<>
										<span>当前预览：{activeVersion.label} (预渲染 MP4)</span>
										<span>·</span>
										<span>{activeVersion.model}</span>
										<span>·</span>
										<span>{formatDuration(activeVersion.durationSec)}</span>
										<span>·</span>
										<span>{formatBytes(activeVersion.fileSizeBytes)}</span>
									</>
								) : vfxState?.baseCut ? (
									<>
										<span>当前预览：原剪辑只读母带</span>
										<span>·</span>
										<span>
											{vfxState.baseCut.width}×{vfxState.baseCut.height} @ {vfxState.baseCut.fps}
											fps
										</span>
										<span>·</span>
										<span>{formatDuration(vfxState.baseCut.durationSec)}</span>
										<span>·</span>
										<span>{formatBytes(vfxState.baseCut.fileSizeBytes)}</span>
									</>
								) : null}
							</div>
						</>
					) : (
						<div className={styles.stageEmpty}>
							<span className={styles.stageEmptyIcon}>
								{loadingState || baking ? (
									<Loader2 size={24} className="animate-spin" />
								) : (
									<Wand2 size={24} />
								)}
							</span>
							<h3 className={styles.stageEmptyTitle}>
								{hasClips ? "准备开始实时 AI 特效包装" : "请先在「剪辑」阶段完成基础剪辑"}
							</h3>
							<p className={styles.stageEmptyText}>
								{hasClips
									? "AI 写完特效后直接在这里实时播放预览（无需等待 FFmpeg 渲染），反复微调满意后点击右上角「导出特效成片」即可渲染成 MP4。"
									: "回到顶部的「剪辑」标签页，导入并剪辑好你的视频片段后，再进入此阶段进行完整的 AI 特效包装。"}
							</p>
							{hasClips ? (
								<button
									type="button"
									className={styles.primaryBtn}
									disabled={baking || running}
									onClick={() => void handlePrepareBaseCut(false)}
								>
									<Lock size={13} />
									{baking ? "正在生成只读母带…" : "锁定当前剪辑并预览母带"}
								</button>
							) : null}
						</div>
					)}
				</div>

				{/* Version history bar */}
				<div className={styles.versionStrip}>
					<span className={styles.versionLabel}>包装版本</span>
					{vfxState && vfxState.versions.length > 0 ? (
						vfxState.versions.map((ver) => {
							const isActive = ver.id === activeVersion?.id && previewSource === "packaged";
							const isOldEdit =
								vfxState.currentEditFingerprint &&
								ver.editFingerprint !== vfxState.currentEditFingerprint;
							return (
								<div
									key={ver.id}
									className={`${styles.versionChip}${isActive ? ` ${styles.versionChipActive}` : ""}`}
									onClick={() => void handleSelectVersion(ver.id)}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											void handleSelectVersion(ver.id);
										}
									}}
									role="button"
									tabIndex={0}
									title={ver.prompt}
								>
									<strong>{ver.label}</strong>
									<span>{ver.kind === "scene" ? "实时" : "MP4"}</span>
									<span>· {ver.model}</span>
									{isOldEdit ? (
										<span style={{ color: "#fbbf24", fontSize: 10.5 }}>(旧剪辑)</span>
									) : null}
									<button
										type="button"
										className={styles.versionDeleteBtn}
										title="删除此版本"
										aria-label={`删除 ${ver.label}`}
										onClick={(e) => {
											e.stopPropagation();
											void handleDeleteVersion(ver.id);
										}}
									>
										<Trash2 size={11} />
									</button>
								</div>
							);
						})
					) : (
						<span style={{ fontSize: 12, color: "var(--muted)" }}>
							暂无包装版本 — 在左侧发一条指令即可秒出实时 v1
						</span>
					)}
				</div>
			</main>
		</div>
	);
}
