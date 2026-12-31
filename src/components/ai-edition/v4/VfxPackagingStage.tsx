import {
	ArrowRight,
	ArrowUp,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Copy,
	FolderOpen,
	History,
	Loader2,
	MessageSquarePlus,
	Pause,
	PenTool,
	Play,
	RefreshCw,
	Settings,
	SlidersHorizontal,
	Sparkles,
	Square,
	Trash2,
	Volume2,
	VolumeX,
	X,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { toFileUrl } from "@/components/video-editor/projectPersistence";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import {
	composeVfxPrompt,
	loadSelectedVfxStylePresetId,
	loadVfxGlobalRules,
	loadVfxStylePresets,
	saveSelectedVfxStylePresetId,
	saveVfxGlobalRules,
	saveVfxStylePresets,
	type VfxGlobalRulesConfig,
	type VfxStylePreset,
} from "@/lib/ai-edition/store/vfxStylePresets";
import { extractVfxFeedback } from "@/lib/ai-edition/vfxIntent";
import { nativeBridgeClient } from "@/native";
import type {
	AiEditionVfxEngineId,
	AiEditionVfxEvent,
	AiEditionVfxFrameAnnotation,
	AiEditionVfxProjectState,
	AiEditionVfxToolLogEntry,
} from "@/native/contracts";
import { VfxAnnotationOverlay } from "./VfxAnnotationOverlay";
import { VfxChatMarkdown } from "./VfxChatMarkdown";
import styles from "./VfxPackagingStage.module.css";
import { VfxStylePresetsModal } from "./VfxStylePresetsModal";

export interface VfxExportBridge {
	canExport: boolean;
	exporting: boolean;
	exportPercent: number;
	triggerExport: () => void;
	cancelExport: () => void;
}

interface VfxPackagingStageProps {
	onOpenProviderSettings: () => void;
	onExportBridgeChange?: (bridge: VfxExportBridge | null) => void;
}

type VfxReasoningEffort = "low" | "medium" | "high" | "xhigh";

const EFFORT_STORAGE_KEY = "zakistudio.vfx.reasoningEffort.v1";
const RAIL_WIDTH_STORAGE_KEY = "zakistudio.vfx.railWidthPx.v1";
const EXPORT_FPS_POLICY_STORAGE_KEY = "zakistudio.vfx.exportFpsPolicy.v1";
type VfxExportFpsPolicy = "source" | "30" | "60";

function loadPersistedWidth(key: string, fallback: number, min: number, max: number): number {
	try {
		const raw = Number(localStorage.getItem(key));
		if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw);
	} catch {
		// ignore
	}
	return fallback;
}
const EFFORT_OPTIONS: Array<{ id: VfxReasoningEffort; label: string }> = [
	{ id: "low", label: "Low" },
	{ id: "medium", label: "Medium" },
	{ id: "high", label: "High" },
	{ id: "xhigh", label: "Extra High" },
];

interface GroupedModelFamily {
	familyId: string;
	displayName: string;
	/** Maps effort tier -> concrete model id when the CLI exposes per-tier ids
	 *  (e.g. `gemini-4-neon-medium`). When empty, `defaultModelId` is used with `--effort`. */
	variants: Partial<Record<VfxReasoningEffort, string>>;
	defaultModelId: string;
}

const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/i;

function formatFamilyDisplayName(rawId: string): string {
	return rawId
		.replace(/^gemini-4-/, "Gemini 4 ")
		.replace(/^gemini-pro-orchestrator-neon$/, "Orchestrator (Neon)")
		.replace(/^gemini-pro-orchestrator$/, "Orchestrator (Carbon)")
		.replace(/^claude-opus-/, "Claude Opus ")
		.replace(/^claude-sonnet-/, "Claude Sonnet ")
		.replace(/-(\d)/g, " $1")
		.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

/**
 * Groups per-effort model variants (e.g. `gemini-4-neon-low/medium/high/xhigh`)
 * into clean Antigravity-style families so the user picks Model -> Thinking effort.
 */
function groupModelFamilies(models: string[]): GroupedModelFamily[] {
	const map = new Map<string, GroupedModelFamily>();
	for (const id of models) {
		const m = EFFORT_SUFFIX_RE.exec(id);
		if (m) {
			const base = m[1];
			const tier = m[2].toLowerCase() as VfxReasoningEffort;
			let entry = map.get(base);
			if (!entry) {
				entry = {
					familyId: base,
					displayName: formatFamilyDisplayName(base),
					variants: {},
					defaultModelId: id,
				};
				map.set(base, entry);
			}
			entry.variants[tier] = id;
			if (tier === "medium") entry.defaultModelId = id;
		} else if (!map.has(id)) {
			map.set(id, {
				familyId: id,
				displayName: id.startsWith("gpt-") ? id : formatFamilyDisplayName(id),
				variants: {},
				defaultModelId: id,
			});
		}
	}
	return Array.from(map.values());
}

function getModelFamilyId(modelId: string): string {
	const m = EFFORT_SUFFIX_RE.exec(modelId);
	return m ? m[1] : modelId;
}

function loadVfxReasoningEffort(): VfxReasoningEffort {
	try {
		const raw = localStorage.getItem(EFFORT_STORAGE_KEY);
		if (raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") return raw;
	} catch {
		// ignore
	}
	return "medium";
}

function formatTimecode(sec: number): string {
	if (!Number.isFinite(sec) || sec < 0) return "00:00";
	const total = Math.floor(sec);
	const mins = Math.floor(total / 60);
	const rem = total % 60;
	return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function formatDurationMinSec(sec: number): string {
	if (!Number.isFinite(sec) || sec < 0) return "00分00秒";
	const total = Math.floor(sec);
	const mins = Math.floor(total / 60);
	const rem = total % 60;
	return `${String(mins).padStart(2, "0")}分${String(rem).padStart(2, "0")}秒`;
}

function formatSessionTime(iso: string): string {
	try {
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return "";
		const now = new Date();
		const sameDay =
			d.getFullYear() === now.getFullYear() &&
			d.getMonth() === now.getMonth() &&
			d.getDate() === now.getDate();
		const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
		if (sameDay) return hhmm;
		return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
	} catch {
		return "";
	}
}

function hasMatchingCurrentEditVersion(state: AiEditionVfxProjectState): boolean {
	const active =
		state.versions.find((v) => v.id === state.activeVersionId) ?? state.versions.at(-1) ?? null;
	return Boolean(
		active &&
			state.currentEditFingerprint &&
			active.editFingerprint === state.currentEditFingerprint,
	);
}

function shortModelName(model: string, engine: AiEditionVfxEngineId): string {
	if (!model) return engine === "antigravity-cli" ? "Antigravity" : "Codex";
	const base = getModelFamilyId(model);
	if (base.startsWith("gpt-")) return base;
	return formatFamilyDisplayName(base);
}

export function VfxPackagingStage({
	onOpenProviderSettings,
	onExportBridgeChange,
}: VfxPackagingStageProps) {
	const document = useProjectStore((s) => s.document);
	const projectId = useProjectStore((s) => s.projectId);
	const llmSnapshot = useLlmStore((s) => s.snapshot);
	const refreshLlm = useLlmStore((s) => s.refresh);

	const [vfxState, setVfxState] = useState<AiEditionVfxProjectState | null>(null);
	const [loadingState, setLoadingState] = useState(false);
	const [baking, setBaking] = useState(false);
	const [running, setRunning] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [exportPercent, setExportPercent] = useState(0);
	const [exportFpsPolicy, setExportFpsPolicy] = useState<VfxExportFpsPolicy>(() => {
		try {
			const saved = localStorage.getItem(EXPORT_FPS_POLICY_STORAGE_KEY);
			if (saved === "30" || saved === "60" || saved === "source") return saved;
		} catch {
			// ignore
		}
		return "source";
	});
	const [stageLabel, setStageLabel] = useState("");
	const [liveThinking, setLiveThinking] = useState("");
	const [liveText, setLiveText] = useState("");
	const [liveTools, setLiveTools] = useState<
		Array<AiEditionVfxToolLogEntry & { pending?: boolean }>
	>([]);
	const [prompt, setPrompt] = useState("");
	const [pendingUserPrompt, setPendingUserPrompt] = useState<string | null>(null);
	const [runElapsedSec, setRunElapsedSec] = useState(0);
	const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
	const [stylePresets, setStylePresets] = useState<VfxStylePreset[]>(() => loadVfxStylePresets());
	const [globalRules, setGlobalRules] = useState<VfxGlobalRulesConfig>(() => loadVfxGlobalRules());
	const [selectedPresetId, setSelectedPresetId] = useState<string | null>(() =>
		loadSelectedVfxStylePresetId(),
	);
	const [styleMenuOpen, setStyleMenuOpen] = useState(false);
	const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
	const [versionMenuOpen, setVersionMenuOpen] = useState(false);
	const [presetsModalOpen, setPresetsModalOpen] = useState(false);
	const [minorEditAdaptBanner, setMinorEditAdaptBanner] = useState(false);
	const [showOtherMediaVersions, setShowOtherMediaVersions] = useState(false);
	const [annotateMode, setAnnotateMode] = useState(false);
	const [pendingAnnotations, setPendingAnnotations] = useState<AiEditionVfxFrameAnnotation[]>([]);
	const [railWidthPx, setRailWidthPx] = useState(() =>
		loadPersistedWidth(RAIL_WIDTH_STORAGE_KEY, 340, 260, 520),
	);
	const [draggingSplitter, setDraggingSplitter] = useState(false);
	const [engine, setEngine] = useState<AiEditionVfxEngineId>("antigravity-cli");
	const [model, setModel] = useState("gemini-4-neon-medium");
	const [reasoningEffort, setReasoningEffort] = useState<VfxReasoningEffort>(() =>
		loadVfxReasoningEffort(),
	);
	const [modelsByEngine, setModelsByEngine] = useState<Record<string, string[]>>({});
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [hoveredFamilyId, setHoveredFamilyId] = useState<string | null>(null);
	const [subMenuTopPx, setSubMenuTopPx] = useState<number>(68);
	const modelMenuRef = useRef<HTMLDivElement | null>(null);
	const [previewSource, setPreviewSource] = useState<"packaged" | "base">("packaged");

	const [scenePlaying, setScenePlaying] = useState(false);
	const [sceneMuted, setSceneMuted] = useState(false);
	const [sceneTime, setSceneTime] = useState(0);
	const [sceneDuration, setSceneDuration] = useState(0);

	const rootRef = useRef<HTMLDivElement | null>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const streamRef = useRef<HTMLDivElement | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const isComposingRef = useRef(false);
	const lastCompositionEndAtRef = useRef(0);
	const userScrolledUpRef = useRef(false);
	const pendingSeekRef = useRef<number | null>(null);
	const runSeqRef = useRef(0);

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
			let next = await nativeBridgeClient.aiEdition.vfxGetState(projectId, document);
			setVfxState(next);
			setRunning(next.running);
			if (next.engine) setEngine(next.engine);
			if (next.model) setModel(next.model);
			if (next.baseCut?.durationSec) setSceneDuration(next.baseCut.durationSec);

			// If the user imported a new video or edited the timeline/captions since the last bake,
			// automatically re-sync the read-only master and handle the two cases distinctly:
			// - new_source: old chat auto-archived into history, clean fresh stage for the new video
			// - minor_edit: keep chat + offer 1-click surgical adaptation of existing VFX
			const detectedChangeKind = next.editChangeKind;
			if (next.baseCutStale && hasClips && !next.running) {
				setBaking(true);
				setStageLabel(
					detectedChangeKind === "new_source"
						? "检测到已更换新视频，正在同步新母带…"
						: "检测到剪辑或字幕已更新，正在同步母带…",
				);
				try {
					next = await nativeBridgeClient.aiEdition.vfxPrepareBaseCut(projectId, document, false);
					setVfxState(next);
					if (next.baseCut?.durationSec) setSceneDuration(next.baseCut.durationSec);
					if (detectedChangeKind === "new_source") {
						setMinorEditAdaptBanner(false);
						setShowOtherMediaVersions(false);
						toast.info("已切换到新视频：旧对话已自动归档至历史记录");
					} else if (detectedChangeKind === "minor_edit") {
						const hasSameSourceVer = next.versions.some(
							(v) =>
								v.id === next.activeVersionId &&
								v.kind === "scene" &&
								v.sourceMediaFingerprint &&
								v.sourceMediaFingerprint === next.currentSourceMediaFingerprint,
						);
						setMinorEditAdaptBanner(hasSameSourceVer);
						toast.info("原剪辑/字幕已自动同步更新");
					} else {
						toast.info("已自动同步最新剪辑母带");
					}
				} catch (syncErr) {
					console.error("Failed to auto-sync VFX base cut:", syncErr);
				} finally {
					setBaking(false);
					setStageLabel("");
				}
			}

			if (hasMatchingCurrentEditVersion(next)) {
				setPreviewSource("packaged");
				setMinorEditAdaptBanner(false);
			} else if (next.baseCut) {
				setPreviewSource("base");
			}
		} catch (err) {
			console.error("Failed to load VFX state:", err);
		} finally {
			setLoadingState(false);
		}
	}, [projectId, document, hasClips]);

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
				// Keep fallback model
			}
		};
		void loadModels();
		return () => {
			cancelled = true;
		};
	}, [engine, modelsByEngine]);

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

	useEffect(() => {
		const bridge = window.electronAPI;
		if (!bridge?.onAiEditionVfxEvent || !projectId) return;
		return bridge.onAiEditionVfxEvent((evt: AiEditionVfxEvent) => {
			if (evt.projectId !== projectId) return;
			switch (evt.kind) {
				case "stage":
					if (evt.stage !== "done") {
						setStageLabel(evt.message);
					}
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

	// Live elapsed seconds ticker while AI is actively working
	useEffect(() => {
		if (!running) {
			setRunElapsedSec(0);
			return;
		}
		const startedAt = Date.now();
		setRunElapsedSec(0);
		const timer = window.setInterval(() => {
			setRunElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
		}, 1000);
		return () => window.clearInterval(timer);
	}, [running]);

	const scrollSignal = `${vfxState?.messages.length ?? 0}:${pendingUserPrompt ? 1 : 0}:${liveText.length}:${liveThinking.length}:${liveTools.length}`;
	useEffect(() => {
		const el = streamRef.current;
		if (!el || !scrollSignal || userScrolledUpRef.current) return;
		el.scrollTop = el.scrollHeight;
	}, [scrollSignal]);

	// Auto-resize composer textarea smoothly like Codex / Antigravity
	useEffect(() => {
		void prompt;
		const el = textareaRef.current;
		if (!el) return;
		el.style.height = "auto";
		const nextHeight = Math.min(160, Math.max(56, el.scrollHeight));
		el.style.height = `${nextHeight}px`;
	}, [prompt]);

	const { currentMediaVersions, otherMediaVersions } = useMemo(() => {
		if (!vfxState) return { currentMediaVersions: [], otherMediaVersions: [] };
		const curSource = vfxState.currentSourceMediaFingerprint;
		const curEdit = vfxState.currentEditFingerprint;
		const current: typeof vfxState.versions = [];
		const other: typeof vfxState.versions = [];
		for (const ver of vfxState.versions) {
			const belongsToCurrent = ver.sourceMediaFingerprint
				? ver.sourceMediaFingerprint === curSource
				: ver.editFingerprint === curEdit;
			if (belongsToCurrent) {
				current.push(ver);
			} else {
				other.push(ver);
			}
		}
		return { currentMediaVersions: current, otherMediaVersions: other };
	}, [vfxState]);

	const activeVersion = useMemo(() => {
		if (!vfxState) return null;
		if (vfxState.activeVersionId) {
			return vfxState.versions.find((v) => v.id === vfxState.activeVersionId) ?? null;
		}
		return currentMediaVersions.at(-1) ?? null;
	}, [vfxState, currentMediaVersions]);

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
				toast.error("请先在「编辑」阶段完成至少一个视频片段。");
				return;
			}
			setBaking(true);
			setStageLabel("正在生成只读剪辑母带…");
			try {
				const next = await nativeBridgeClient.aiEdition.vfxPrepareBaseCut(
					projectId,
					document,
					force,
				);
				setVfxState(next);
				if (next.baseCut?.durationSec) setSceneDuration(next.baseCut.durationSec);
				setPreviewSource(hasMatchingCurrentEditVersion(next) ? "packaged" : "base");
				toast.success("只读剪辑母带已同步。");
			} catch (err) {
				toast.error(err instanceof Error ? err.message : "生成剪辑母带失败");
			} finally {
				setBaking(false);
				setStageLabel("");
			}
		},
		[projectId, document, hasClips],
	);

	const selectedPreset = useMemo(
		() => (selectedPresetId ? (stylePresets.find((p) => p.id === selectedPresetId) ?? null) : null),
		[selectedPresetId, stylePresets],
	);

	const handleSelectEffort = useCallback((next: VfxReasoningEffort) => {
		setReasoningEffort(next);
		try {
			localStorage.setItem(EFFORT_STORAGE_KEY, next);
		} catch {
			// ignore
		}
	}, []);

	const handleSelectPreset = useCallback((id: string | null) => {
		setSelectedPresetId(id);
		saveSelectedVfxStylePresetId(id);
	}, []);

	const userHistoryMessages = useMemo(
		() => (vfxState?.messages ?? []).map(extractVfxFeedback).filter(Boolean),
		[vfxState?.messages],
	);

	const handleStartResize = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			const startX = e.clientX;
			const startRail = railWidthPx;
			const totalWidth = rootRef.current?.getBoundingClientRect().width ?? window.innerWidth;
			const minStageWidth = 320;
			let latestWidth = startRail;

			setDraggingSplitter(true);
			window.document.body.style.cursor = "col-resize";
			window.document.body.style.userSelect = "none";

			const onMove = (ev: PointerEvent) => {
				const dx = ev.clientX - startX;
				const maxRail = Math.min(540, totalWidth - minStageWidth);
				latestWidth = Math.round(Math.max(260, Math.min(Math.max(260, maxRail), startRail + dx)));
				setRailWidthPx(latestWidth);
			};

			const onUp = () => {
				setDraggingSplitter(false);
				window.document.body.style.cursor = "";
				window.document.body.style.userSelect = "";
				try {
					localStorage.setItem(RAIL_WIDTH_STORAGE_KEY, String(latestWidth));
				} catch {
					// ignore
				}
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onUp);
			};

			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onUp);
		},
		[railWidthPx],
	);

	const handleSavePresets = useCallback(
		(
			next: VfxStylePreset[],
			selectId: string | null | undefined,
			nextGlobalRules: VfxGlobalRulesConfig,
		) => {
			setStylePresets(next);
			saveVfxStylePresets(next);
			setGlobalRules(nextGlobalRules);
			saveVfxGlobalRules(nextGlobalRules);
			if (selectId !== undefined) {
				const validSelect = selectId && next.some((p) => p.id === selectId) ? selectId : null;
				if (selectedPresetId && !next.some((p) => p.id === selectedPresetId)) {
					setSelectedPresetId(validSelect);
					saveSelectedVfxStylePresetId(validSelect);
				}
			}
			toast.success("风格预设与公共规则已保存");
		},
		[selectedPresetId],
	);

	const handleRunPackaging = useCallback(
		async (
			overrideInput?: string,
			overridePreset?: VfxStylePreset | null,
			options?: { adaptExisting?: boolean },
		) => {
			const effectivePreset = overridePreset !== undefined ? overridePreset : selectedPreset;
			const rawInput = overrideInput !== undefined ? overrideInput : prompt;
			const trimmedInput = rawInput.trim();
			const activeAnnotations =
				overrideInput === undefined && pendingAnnotations.length > 0 ? pendingAnnotations : [];
			const annotationSummaryText =
				activeAnnotations.length > 0
					? activeAnnotations
							.map((a) => `[标注 #${a.index} @ ${formatTimecode(a.timeSec)}] ${a.note}`)
							.join("\n")
					: "";
			const effectiveUserMessage =
				activeAnnotations.length > 0
					? [trimmedInput, annotationSummaryText].filter(Boolean).join("\n")
					: trimmedInput;

			const activeGlobalRulesPrompt = globalRules.enabled ? globalRules.prompt : "";
			// Keep the brief intact on every turn. Scope is resolved against the selected
			// version in the main process, using only the user's actual instruction.
			const composed = composeVfxPrompt(
				effectivePreset,
				effectiveUserMessage,
				activeGlobalRulesPrompt,
			);
			const displayMessage = effectiveUserMessage || composed.displayMessage;

			if (!composed.prompt || !projectId || !document || running) return;
			if (!hasClips) {
				toast.error("时间轴为空，请先在「编辑」阶段剪辑视频。");
				return;
			}
			setMinorEditAdaptBanner(false);
			if (activeAnnotations.length > 0) {
				setPendingAnnotations([]);
				setAnnotateMode(false);
			}

			const seq = ++runSeqRef.current;
			setRunning(true);
			userScrolledUpRef.current = false;
			setPendingUserPrompt(displayMessage);
			setLiveThinking("");
			setLiveText("");
			setLiveTools([]);
			setStageLabel("正在准备特效制作…");
			if (overrideInput === undefined) setPrompt("");

			try {
				const res = await nativeBridgeClient.aiEdition.vfxRun({
					projectId,
					document,
					prompt: composed.prompt,
					instruction: effectiveUserMessage,
					displayMessage,
					engine,
					model: model || undefined,
					reasoningEffort,
					freeformMode: composed.freeformMode,
					adaptExisting: options?.adaptExisting,
					annotations: activeAnnotations.length > 0 ? activeAnnotations : undefined,
				});
				if (runSeqRef.current !== seq) {
					setVfxState(res.state);
					return;
				}
				setVfxState(res.state);
				if (res.success && res.version) {
					setScenePlaying(false);
					setSceneTime(0);
					setPreviewSource("packaged");
					toast.success(`已生成 ${res.version.label}，可立即预览。`);
				} else if (!res.success && res.error && !/cancelled/i.test(res.error)) {
					toast.error(res.error);
				}
			} catch (err) {
				if (runSeqRef.current === seq) {
					toast.error(err instanceof Error ? err.message : "AI 特效包装执行失败");
				}
			} finally {
				if (runSeqRef.current === seq) {
					setRunning(false);
					setPendingUserPrompt(null);
					setStageLabel("");
					setLiveThinking("");
					setLiveText("");
					setLiveTools([]);
				}
			}
		},
		[
			selectedPreset,
			globalRules,
			prompt,
			pendingAnnotations,
			projectId,
			document,
			running,
			hasClips,
			engine,
			model,
			reasoningEffort,
		],
	);

	const handleCancel = useCallback(async () => {
		if (!projectId) return;
		runSeqRef.current += 1;
		setRunning(false);
		setPendingUserPrompt(null);
		setStageLabel("");
		setLiveThinking("");
		setLiveText("");
		setLiveTools([]);
		await nativeBridgeClient.aiEdition.vfxCancel(projectId);
		toast.info("已中止当前制作");
		void loadState();
	}, [projectId, loadState]);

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
		},
		[projectId, document],
	);

	const handleResetSession = useCallback(async () => {
		if (!projectId || !document || running) return;
		const next = await nativeBridgeClient.aiEdition.vfxResetSession(projectId, document);
		setVfxState(next);
		toast.success("已开启新对话（旧对话已保存在历史记录中）");
	}, [projectId, document, running]);

	const handleSelectSession = useCallback(
		async (sessionId: string) => {
			if (!projectId || !document || running) return;
			const next = await nativeBridgeClient.aiEdition.vfxSelectSession(
				projectId,
				document,
				sessionId,
			);
			setVfxState(next);
			setPreviewSource(hasMatchingCurrentEditVersion(next) ? "packaged" : "base");
			setHistoryMenuOpen(false);
		},
		[projectId, document, running],
	);

	const handleDeleteSession = useCallback(
		async (sessionId: string) => {
			if (!projectId || !document || running) return;
			const next = await nativeBridgeClient.aiEdition.vfxDeleteSession(
				projectId,
				document,
				sessionId,
			);
			setVfxState(next);
		},
		[projectId, document, running],
	);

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
				exportFpsPolicy,
			);
			if (res.canceled) {
				toast.info("已停止导出渲染");
				return;
			}
			if (res.success && res.outputPath) {
				toast.success(`成片已导出：${res.outputPath}`);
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
	}, [projectId, activeVersion, exporting, document?.project.title, exportFpsPolicy]);

	const handleCancelExport = useCallback(async () => {
		if (!projectId) return;
		await nativeBridgeClient.aiEdition.vfxCancelExport(projectId);
	}, [projectId]);

	const handleOpenWorkspace = useCallback(async () => {
		if (!projectId) return;
		await nativeBridgeClient.aiEdition.vfxOpenWorkspace(projectId);
	}, [projectId]);

	const handleSeekPreview = useCallback(
		(seconds: number) => {
			const maxDur = sceneDuration || vfxState?.baseCut?.durationSec || 0;
			const clamped = Math.max(0, maxDur > 0 ? Math.min(seconds, maxDur) : seconds);
			setSceneTime(clamped);
			if (isLiveScenePreview) {
				sendToScene({ type: "seek", time: clamped });
			} else if (videoRef.current) {
				videoRef.current.currentTime = Math.min(clamped, videoRef.current.duration || clamped);
			}
		},
		[isLiveScenePreview, sceneDuration, vfxState?.baseCut?.durationSec, sendToScene],
	);

	const handleTogglePlay = useCallback(() => {
		if (isLiveScenePreview) {
			const next = !scenePlaying;
			setScenePlaying(next);
			sendToScene({ type: next ? "play" : "pause" });
			return;
		}
		const vid = videoRef.current;
		if (!vid) return;
		if (vid.paused || vid.ended) {
			if (vid.ended) vid.currentTime = 0;
			void vid.play().catch(() => {
				// ignore autoplay rejection
			});
		} else {
			vid.pause();
		}
	}, [isLiveScenePreview, scenePlaying, sendToScene]);

	const handleToggleMute = useCallback(() => {
		const next = !sceneMuted;
		setSceneMuted(next);
		if (isLiveScenePreview) {
			sendToScene({ type: "setMuted", muted: next });
		} else if (videoRef.current) {
			videoRef.current.muted = next;
		}
	}, [isLiveScenePreview, sceneMuted, sendToScene]);

	const handlePausePlayback = useCallback(() => {
		setScenePlaying(false);
		if (isLiveScenePreview) {
			sendToScene({ type: "pause" });
		} else if (videoRef.current && !videoRef.current.paused) {
			videoRef.current.pause();
		}
	}, [isLiveScenePreview, sendToScene]);

	const handleToggleAnnotateMode = useCallback(() => {
		setAnnotateMode((prev) => {
			const next = !prev;
			if (next) handlePausePlayback();
			return next;
		});
	}, [handlePausePlayback]);

	const handleAddAnnotation = useCallback(
		(ann: Omit<AiEditionVfxFrameAnnotation, "id" | "index">) => {
			setPendingAnnotations((prev) => [
				...prev,
				{
					...ann,
					id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
					index: prev.length + 1,
				},
			]);
		},
		[],
	);

	const handleRemoveAnnotation = useCallback((id: string) => {
		setPendingAnnotations((prev) =>
			prev.filter((item) => item.id !== id).map((item, idx) => ({ ...item, index: idx + 1 })),
		);
	}, []);

	const hasPlayableMedia = (isLiveScenePreview && Boolean(liveSceneUrl)) || Boolean(activeVideoUrl);

	// Studio keyboard shortcuts: Space to play/pause, Left/Right arrows to scrub, M to mute
	useEffect(() => {
		if (!hasPlayableMedia || presetsModalOpen) return;
		const onKeyDown = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			const tag = target?.tagName;
			const isTextInput =
				tag === "TEXTAREA" ||
				tag === "SELECT" ||
				Boolean(target?.isContentEditable) ||
				(tag === "INPUT" && (target as HTMLInputElement).type !== "range");
			if (isTextInput) return;

			if (e.code === "Space" && !e.metaKey && !e.ctrlKey && !e.altKey) {
				e.preventDefault();
				handleTogglePlay();
			} else if (e.key === "ArrowLeft" && !e.metaKey && !e.ctrlKey && !e.altKey) {
				e.preventDefault();
				handleSeekPreview(sceneTime - (e.shiftKey ? 5 : 2));
			} else if (e.key === "ArrowRight" && !e.metaKey && !e.ctrlKey && !e.altKey) {
				e.preventDefault();
				handleSeekPreview(sceneTime + (e.shiftKey ? 5 : 2));
			} else if ((e.key === "m" || e.key === "M") && !e.metaKey && !e.ctrlKey && !e.altKey) {
				e.preventDefault();
				handleToggleMute();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		hasPlayableMedia,
		presetsModalOpen,
		sceneTime,
		handleTogglePlay,
		handleSeekPreview,
		handleToggleMute,
	]);

	const handleCopyMessage = useCallback(async (id: string, content: string) => {
		try {
			await navigator.clipboard.writeText(content);
			setCopiedMsgId(id);
			window.setTimeout(() => {
				setCopiedMsgId((curr) => (curr === id ? null : curr));
			}, 1500);
		} catch {
			// ignore clipboard failures
		}
	}, []);

	// Expose export state + handlers to the single TopBar Export CTA so we never
	// render two competing Export buttons on screen.
	useEffect(() => {
		if (!onExportBridgeChange) return;
		onExportBridgeChange({
			canExport: Boolean(activeVersion) && !running,
			exporting,
			exportPercent,
			triggerExport: () => void handleExportPackaged(),
			cancelExport: () => void handleCancelExport(),
		});
		return () => onExportBridgeChange(null);
	}, [
		onExportBridgeChange,
		activeVersion,
		running,
		exporting,
		exportPercent,
		handleExportPackaged,
		handleCancelExport,
	]);

	const availableModels = modelsByEngine[engine] ?? (model ? [model] : []);
	const modelFamilies = useMemo(() => groupModelFamilies(availableModels), [availableModels]);
	const activeFamilyId = getModelFamilyId(model);
	const focusedFamily = useMemo(
		() =>
			hoveredFamilyId ? (modelFamilies.find((f) => f.familyId === hoveredFamilyId) ?? null) : null,
		[modelFamilies, hoveredFamilyId],
	);
	const currentEffortLabel =
		EFFORT_OPTIONS.find((e) => e.id === reasoningEffort)?.label ?? "Medium";
	const engineConnected = engine === "antigravity-cli" ? agyConnected : codexConnected;
	const videoAspectRatio =
		vfxState?.baseCut && vfxState.baseCut.width > 0 && vfxState.baseCut.height > 0
			? vfxState.baseCut.width / vfxState.baseCut.height
			: 16 / 9;
	const totalDuration = sceneDuration || vfxState?.baseCut?.durationSec || 0;

	return (
		<div ref={rootRef} className={styles.root}>
			{/* ─── LEFT: CALM DIRECTOR RAIL ─── */}
			<aside className={styles.rail} style={{ width: railWidthPx }}>
				<div className={styles.railHeader}>
					<div
						className={styles.protectionBadge}
						title={
							vfxState?.baseCut
								? `原剪辑只读保护 · ${vfxState.baseCut.width}×${vfxState.baseCut.height} · ${formatTimecode(vfxState.baseCut.durationSec)}`
								: "原剪辑只读保护，特效包装绝不修改时间轴"
						}
					>
						<span
							className={`${styles.statusDot} ${
								vfxState?.baseCutStale && vfxState.baseCut
									? styles.statusDotWarn
									: vfxState?.baseCut
										? ""
										: styles.statusDotIdle
							}`}
						/>
						<span className={styles.protectionText}>
							{vfxState?.baseCutStale && vfxState.baseCut
								? "剪辑已变更"
								: vfxState?.baseCut
									? `原剪辑已锁定 · ${formatTimecode(vfxState.baseCut.durationSec)}`
									: "原剪辑只读保护"}
						</span>
					</div>

					<div className={styles.railHeaderActions}>
						{hasClips && vfxState?.baseCutStale ? (
							<button
								type="button"
								className={styles.ghostBtn}
								disabled={baking || running}
								title="同步最新剪辑母带"
								onClick={() => void handlePrepareBaseCut(true)}
							>
								<RefreshCw size={12} className={baking ? "animate-spin" : undefined} />
								{vfxState.baseCut ? "同步" : "锁定母带"}
							</button>
						) : null}
						<Popover open={historyMenuOpen} onOpenChange={setHistoryMenuOpen}>
							<PopoverTrigger asChild>
								<button
									type="button"
									className={styles.ghostIconBtn}
									disabled={running || !(vfxState?.sessions?.length ?? 0)}
									title={`历史对话（${vfxState?.sessions?.length ?? 0} 个）`}
									aria-label="历史对话"
								>
									<History size={13} />
								</button>
							</PopoverTrigger>
							<PopoverContent
								align="end"
								side="bottom"
								sideOffset={6}
								animated={false}
								className="w-auto border-0 bg-transparent p-0 shadow-none"
							>
								<div className={styles.sessionMenu}>
									<div className={styles.popoverHeader}>
										<span>历史对话 ({vfxState?.sessions?.length ?? 0})</span>
									</div>
									<div className={styles.sessionList}>
										{(vfxState?.sessions ?? []).map((sess) => {
											const isActive = sess.id === vfxState?.activeSessionId;
											return (
												<div
													key={sess.id}
													className={`${styles.sessionRow}${isActive ? ` ${styles.sessionRowActive}` : ""}`}
												>
													<button
														type="button"
														className={styles.sessionRowMain}
														onClick={() => void handleSelectSession(sess.id)}
													>
														<span className={styles.sessionRowTitle}>{sess.title}</span>
														<span className={styles.sessionRowMeta}>
															{sess.messageCount} 条 · {formatSessionTime(sess.updatedAt)}
														</span>
													</button>
													{isActive ? (
														<Check size={12} color="var(--accent)" className="shrink-0" />
													) : null}
													<button
														type="button"
														className={styles.sessionDeleteBtn}
														title="删除此历史对话"
														aria-label="删除此历史对话"
														onClick={(e) => {
															e.stopPropagation();
															void handleDeleteSession(sess.id);
														}}
													>
														<Trash2 size={11} />
													</button>
												</div>
											);
										})}
									</div>
								</div>
							</PopoverContent>
						</Popover>
						<button
							type="button"
							className={styles.ghostIconBtn}
							disabled={running || !vfxState?.messages.length}
							title="开启新对话（当前对话会自动保存到历史记录）"
							aria-label="新对话"
							onClick={() => void handleResetSession()}
						>
							<MessageSquarePlus size={13} />
						</button>
					</div>
				</div>

				{!engineConnected ? (
					<div className={styles.inlineNotice}>
						<span>
							{engine === "antigravity-cli" ? "Antigravity CLI 未连接" : "Codex CLI 未连接"}
						</span>
						<button type="button" className={styles.ghostBtn} onClick={onOpenProviderSettings}>
							配置
						</button>
					</div>
				) : null}

				{minorEditAdaptBanner && !running ? (
					<div className={styles.inlineNotice}>
						<span>原剪辑或字幕已同步更新</span>
						<div className={styles.railHeaderActions}>
							<button
								type="button"
								className={styles.ghostBtn}
								title="保留当前特效设计，仅按最新的剪辑时长和字幕重新对齐"
								onClick={() =>
									void handleRunPackaging(
										"原剪辑母带（input/base-cut.mp4）或校准字幕（input/transcript.json）已更新。请保留当前 output/scene.html 的整体视觉风格与设计，仅根据最新时长、口播节奏和字幕文本重新对齐时间码与文案，并抽帧确认无错位。",
										undefined,
										{ adaptExisting: true },
									)
								}
							>
								适配现有特效
							</button>
							<button
								type="button"
								className={styles.ghostIconBtn}
								title="关闭提示"
								aria-label="关闭提示"
								onClick={() => setMinorEditAdaptBanner(false)}
							>
								<X size={11} />
							</button>
						</div>
					</div>
				) : null}

				{/* Conversation stream */}
				<div
					ref={streamRef}
					className={styles.stream}
					onScroll={() => {
						const el = streamRef.current;
						if (!el) return;
						const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
						userScrolledUpRef.current = distFromBottom > 48;
					}}
				>
					{(!vfxState || vfxState.messages.length === 0) && !pendingUserPrompt ? (
						<div className={styles.emptyPane}>
							<div className={styles.emptyHero}>
								<h2 className={styles.emptyTitle}>交给 AI 包装这条视频</h2>
								<p className={styles.emptyLead}>
									实时预览、改完秒看，满意后再导出 MP4。原剪辑始终只读受保护。
								</p>
							</div>

							<div className={styles.quickList}>
								<button
									type="button"
									className={`${styles.quickRow} ${styles.quickRowFeatured}`}
									disabled={running || !hasClips}
									onClick={() => {
										handleSelectPreset(null);
										void handleRunPackaging("", null);
									}}
								>
									<span className={styles.quickRowBody}>
										<span className={styles.quickRowTitle}>
											<Sparkles size={12} color="var(--accent)" />
											自由包装（无风格预设）
										</span>
										<span className={styles.quickRowHint}>由 AI 根据视频内容选择视觉风格</span>
									</span>
									<ArrowRight size={13} className={styles.quickRowArrow} />
								</button>

								{stylePresets.map((item) => (
									<button
										key={item.id}
										type="button"
										className={styles.quickRow}
										disabled={running || !hasClips}
										onClick={() => {
											handleSelectPreset(item.id);
											void handleRunPackaging("", item);
										}}
									>
										<span className={styles.quickRowBody}>
											<span className={styles.quickRowTitle}>{item.name}</span>
											<span className={styles.quickRowHint}>
												{item.summary || item.prompt.slice(0, 40)}
											</span>
										</span>
										<ArrowRight size={13} className={styles.quickRowArrow} />
									</button>
								))}
							</div>
						</div>
					) : (
						(vfxState?.messages ?? []).map((msg) => {
							if (msg.role === "user") {
								return (
									<div key={msg.id} className={styles.msgUser}>
										{msg.content}
									</div>
								);
							}
							const linkedVersion = msg.versionId
								? vfxState?.versions.find((v) => v.id === msg.versionId)
								: null;
							const isLinkedActive =
								Boolean(linkedVersion) &&
								linkedVersion?.id === activeVersion?.id &&
								previewSource === "packaged";

							return (
								<div key={msg.id} className={styles.msgAssistant}>
									<div className={styles.msgHead}>
										<span>{shortModelName(msg.model ?? "", msg.engine ?? "antigravity-cli")}</span>
										<span className={styles.msgHeadRight}>
											{msg.durationMs ? (
												<span className={styles.msgMetaMono}>
													{formatDurationMinSec(msg.durationMs / 1000)}
												</span>
											) : null}
											<button
												type="button"
												className={styles.copyBtn}
												title="复制回复"
												aria-label="复制回复"
												onClick={() => void handleCopyMessage(msg.id, msg.content)}
											>
												{copiedMsgId === msg.id ? <Check size={11} /> : <Copy size={11} />}
											</button>
										</span>
									</div>

									{msg.thinking || (msg.toolCalls && msg.toolCalls.length > 0) ? (
										<details className={styles.foldout}>
											<summary>
												<ChevronRight size={12} />
												<span>
													{msg.toolCalls?.length
														? `执行了 ${msg.toolCalls.length} 个步骤`
														: "查看思考过程"}
												</span>
											</summary>
											<div className={styles.foldoutBody}>
												{msg.thinking ? (
													<pre className={styles.thinkingPre}>{msg.thinking}</pre>
												) : null}
												{msg.toolCalls?.slice(-12).map((tc, idx) => (
													<div key={`${msg.id}-t-${idx}`} className={styles.toolRow}>
														{tc.ok ? (
															<CheckCircle2 size={11} color="var(--success)" />
														) : (
															<XCircle size={11} color="var(--danger)" />
														)}
														<span>{tc.name}</span>
														{tc.summary ? (
															<span className={styles.toolSummary}>{tc.summary}</span>
														) : null}
													</div>
												))}
											</div>
										</details>
									) : null}

									<div className={styles.msgBody}>
										<VfxChatMarkdown
											content={msg.content}
											onSeekTime={handleSeekPreview}
											onOpenWorkspace={() => void handleOpenWorkspace()}
										/>
									</div>

									{linkedVersion ? (
										<div className={styles.msgVersionRow}>
											<button
												type="button"
												className={`${styles.msgVersionChip}${isLinkedActive ? ` ${styles.msgVersionChipActive}` : ""}`}
												onClick={() => void handleSelectVersion(linkedVersion.id)}
											>
												<Sparkles size={11} color="var(--accent)" />
												<span>
													{linkedVersion.label} · {isLinkedActive ? "预览中" : "查看此版"}
												</span>
											</button>
										</div>
									) : null}

									{msg.error ? <div className={styles.msgError}>{msg.error}</div> : null}
								</div>
							);
						})
					)}

					{pendingUserPrompt ? <div className={styles.msgUser}>{pendingUserPrompt}</div> : null}

					{running ? (
						<div className={styles.msgAssistant}>
							<div className={styles.liveCard}>
								<div className={styles.liveStatusBar}>
									<div className={styles.liveStatusLeft}>
										<span className={styles.liveOrb} aria-hidden>
											<span className={styles.liveOrbRing} />
											<span className={styles.liveOrbCore} />
										</span>
										<span className={styles.liveStatusText}>
											{stageLabel || "正在分析视频并编写实时特效…"}
										</span>
									</div>
									<span className={styles.liveElapsed}>{formatDurationMinSec(runElapsedSec)}</span>
								</div>
								<div className={styles.liveBeamTrack} aria-hidden>
									<span className={styles.liveBeam} />
								</div>
							</div>

							{liveThinking ? (
								<details className={styles.foldout}>
									<summary>
										<ChevronRight size={12} />
										<span>思考过程</span>
									</summary>
									<div className={styles.foldoutBody}>
										<pre className={styles.thinkingPre}>{liveThinking}</pre>
									</div>
								</details>
							) : null}

							{liveTools.length > 0 ? (
								<div className={styles.foldoutBody}>
									{liveTools.slice(-6).map((tc, idx) => (
										<div key={`live-t-${idx}`} className={styles.toolRow}>
											{tc.pending ? (
												<Loader2 size={11} className="animate-spin" />
											) : tc.ok ? (
												<CheckCircle2 size={11} color="var(--success)" />
											) : (
												<XCircle size={11} color="var(--danger)" />
											)}
											<span>{tc.name}</span>
											{tc.summary ? <span className={styles.toolSummary}>{tc.summary}</span> : null}
										</div>
									))}
								</div>
							) : null}

							{liveText ? (
								<div className={styles.msgBody}>
									<VfxChatMarkdown
										content={liveText}
										onSeekTime={handleSeekPreview}
										onOpenWorkspace={() => void handleOpenWorkspace()}
									/>
								</div>
							) : null}
						</div>
					) : null}
				</div>

				{/* Integrated Antigravity-style Composer */}
				<div className={styles.composerWrap}>
					{/* Style preset + Debug row neatly above the input so bottom bar stays spacious */}
					<div className={styles.composerTopRow}>
						<Popover open={styleMenuOpen} onOpenChange={setStyleMenuOpen}>
							<PopoverTrigger asChild>
								<button
									type="button"
									className={`${styles.freeformToggle}${selectedPreset ? ` ${styles.freeformToggleActive}` : ""}`}
									disabled={running}
									title="选择或自定义视频风格预设提示词"
								>
									<Sparkles size={11} />
									<span className={styles.modelTriggerLabel} style={{ maxWidth: 180 }}>
										{selectedPreset ? selectedPreset.name : "无风格 · 自由发挥"}
									</span>
									<ChevronDown size={11} />
								</button>
							</PopoverTrigger>
							<PopoverContent
								align="start"
								side="top"
								sideOffset={8}
								animated={false}
								className="w-auto border-0 bg-transparent p-0 shadow-none"
							>
								<div className={styles.popoverMenu}>
									<div className={styles.popoverScroll}>
										<button
											type="button"
											className={`${styles.popoverItem}${!selectedPreset ? ` ${styles.popoverItemActive}` : ""}`}
											onClick={() => {
												handleSelectPreset(null);
												setStyleMenuOpen(false);
											}}
										>
											<span className={styles.modelTriggerLabel}>无风格（自由发挥）</span>
											{!selectedPreset ? <Check size={12} /> : null}
										</button>

										<div className={styles.popoverDivider} />

										{stylePresets.map((item) => {
											const active = item.id === selectedPreset?.id;
											return (
												<button
													key={item.id}
													type="button"
													className={`${styles.popoverItem}${active ? ` ${styles.popoverItemActive}` : ""}`}
													title={item.summary || item.prompt}
													onClick={() => {
														handleSelectPreset(item.id);
														setStyleMenuOpen(false);
													}}
												>
													<span className={styles.modelTriggerLabel}>{item.name}</span>
													{active ? <Check size={12} /> : null}
												</button>
											);
										})}
									</div>

									<div className={styles.popoverDivider} />
									<button
										type="button"
										className={styles.popoverItem}
										onClick={() => {
											setStyleMenuOpen(false);
											setPresetsModalOpen(true);
										}}
									>
										<span>管理 / 自定义风格预设…</span>
										<SlidersHorizontal size={12} />
									</button>
								</div>
							</PopoverContent>
						</Popover>
					</div>

					{pendingAnnotations.length > 0 ? (
						<div className={styles.annTray}>
							{pendingAnnotations.map((ann) => (
								<div key={ann.id} className={styles.annChip}>
									<button
										type="button"
										className={styles.annChipBtn}
										title={`跳转到 ${formatTimecode(ann.timeSec)} 查看标注 #${ann.index}`}
										onClick={() => handleSeekPreview(ann.timeSec)}
									>
										<span className={styles.annChipNum}>#{ann.index}</span>
										<span className={styles.annChipTime}>{formatTimecode(ann.timeSec)}</span>
										<span className={styles.annChipNote}>{ann.note}</span>
									</button>
									<button
										type="button"
										className={styles.versionDelete}
										aria-label={`删除标注 #${ann.index}`}
										onClick={() => handleRemoveAnnotation(ann.id)}
									>
										<X size={10} />
									</button>
								</div>
							))}
						</div>
					) : null}

					<div className={styles.composerBox}>
						<textarea
							ref={textareaRef}
							className={styles.textarea}
							placeholder={
								vfxState?.messages.length
									? selectedPreset
										? `按「${selectedPreset.name}」继续调整，或补充具体细节…`
										: "继续调整特效细节…"
									: selectedPreset
										? `已选「${selectedPreset.name}」，可直接发送开始，或补充要求…`
										: "可直接发送一键自由包装，或输入你的想法…"
							}
							value={prompt}
							disabled={running}
							onChange={(e) => setPrompt(e.target.value)}
							onCompositionStart={() => {
								isComposingRef.current = true;
							}}
							onCompositionEnd={() => {
								isComposingRef.current = false;
								lastCompositionEndAtRef.current = Date.now();
							}}
							onKeyDown={(e) => {
								// Ignore Enter while IME composition is active (including macOS WebKit/Chromium
								// trailing keydown fired right after compositionend with keyCode 229).
								const imeActive =
									isComposingRef.current ||
									e.nativeEvent.isComposing ||
									e.keyCode === 229 ||
									Date.now() - lastCompositionEndAtRef.current < 80;
								if (imeActive) return;

								if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
									e.preventDefault();
									void handleRunPackaging();
									return;
								}

								// Up-arrow on empty input recalls the last user prompt (like Codex / terminal)
								if (e.key === "ArrowUp" && !prompt.trim()) {
									const lastUser = [...(vfxState?.messages ?? [])]
										.reverse()
										.find((m) => m.role === "user");
									if (lastUser) {
										e.preventDefault();
										setPrompt(extractVfxFeedback(lastUser));
									}
								}
							}}
						/>

						<div className={styles.composerBar}>
							<div className={styles.composerControls}>
								<Popover
									open={modelMenuOpen}
									onOpenChange={(open) => {
										setModelMenuOpen(open);
										if (!open) setHoveredFamilyId(null);
									}}
								>
									<PopoverTrigger asChild>
										<button
											type="button"
											className={styles.modelTrigger}
											disabled={running}
											title="切换 AI 模型与 Thinking effort"
										>
											<span
												className={`${styles.statusDot} ${engineConnected ? "" : styles.statusDotIdle}`}
											/>
											<span className={styles.modelTriggerLabel}>
												{shortModelName(model, engine)}
											</span>
											<span className={styles.effortTag}>{currentEffortLabel}</span>
											<ChevronDown size={12} color="var(--muted)" />
										</button>
									</PopoverTrigger>
									<PopoverContent
										align="start"
										side="top"
										sideOffset={8}
										animated={false}
										className="w-auto border-0 bg-transparent p-0 shadow-none"
									>
										<div
											ref={modelMenuRef}
											className={styles.modelPopoverShell}
											onMouseLeave={() => setHoveredFamilyId(null)}
										>
											{/* Primary panel: Engine + Model families */}
											<div className={styles.popoverMenu}>
												<div className={styles.popoverHeader}>
													<span>Model</span>
												</div>
												<div
													className={styles.popoverTabs}
													onMouseEnter={() => setHoveredFamilyId(null)}
												>
													<button
														type="button"
														className={`${styles.popoverTab}${engine === "antigravity-cli" ? ` ${styles.popoverTabActive}` : ""}`}
														onClick={() => {
															setEngine("antigravity-cli");
															setHoveredFamilyId(null);
														}}
													>
														<span
															className={`${styles.statusDot} ${agyConnected ? "" : styles.statusDotIdle}`}
														/>
														Antigravity
													</button>
													<button
														type="button"
														className={`${styles.popoverTab}${engine === "codex-cli" ? ` ${styles.popoverTabActive}` : ""}`}
														onClick={() => {
															setEngine("codex-cli");
															setHoveredFamilyId(null);
														}}
													>
														<span
															className={`${styles.statusDot} ${codexConnected ? "" : styles.statusDotIdle}`}
														/>
														Codex
													</button>
												</div>

												<div className={styles.popoverScroll}>
													{modelFamilies.map((fam) => {
														const isCurrent = fam.familyId === activeFamilyId;
														const isHovered = fam.familyId === hoveredFamilyId;
														const alignSubMenu = (el: HTMLButtonElement) => {
															setHoveredFamilyId(fam.familyId);
															const menuEl = modelMenuRef.current;
															if (!menuEl) return;
															const rowRect = el.getBoundingClientRect();
															const menuRect = menuEl.getBoundingClientRect();
															const rawTop = rowRect.top - menuRect.top - 32;
															const maxTop = Math.max(0, menuRect.height - 168);
															setSubMenuTopPx(Math.max(0, Math.min(rawTop, maxTop)));
														};
														return (
															<button
																key={fam.familyId}
																type="button"
																className={`${styles.popoverItem}${isHovered ? ` ${styles.popoverItemActive}` : ""}`}
																style={
																	isCurrent && !isHovered
																		? { color: "var(--fg)", fontWeight: 500 }
																		: undefined
																}
																onMouseEnter={(e) => alignSubMenu(e.currentTarget)}
																onFocus={(e) => alignSubMenu(e.currentTarget)}
																onClick={() => {
																	const chosenId =
																		fam.variants[reasoningEffort] ?? fam.defaultModelId;
																	setModel(chosenId);
																	setModelMenuOpen(false);
																}}
															>
																<span className={styles.popoverItemLeft}>
																	<span className={styles.modelTriggerLabel}>
																		{fam.displayName}
																	</span>
																	{isCurrent ? (
																		<span className={styles.popoverItemEffort}>
																			{currentEffortLabel}
																		</span>
																	) : null}
																</span>
																<ChevronRight size={12} color="var(--muted-soft)" />
															</button>
														);
													})}
												</div>

												<div className={styles.popoverDivider} />
												<button
													type="button"
													className={styles.popoverItem}
													onMouseEnter={() => setHoveredFamilyId(null)}
													onClick={() => {
														setModelMenuOpen(false);
														onOpenProviderSettings();
													}}
												>
													<span>AI 引擎设置…</span>
													<Settings size={12} />
												</button>
											</div>

											{/* Secondary cascading panel aligned directly to the hovered model row */}
											{focusedFamily ? (
												<div className={styles.popoverSubAnchor} style={{ top: subMenuTopPx }}>
													<div className={styles.popoverSubMenu}>
														<div className={styles.popoverHeader}>
															<span>Thinking effort</span>
														</div>
														{EFFORT_OPTIONS.filter(
															(opt) =>
																Object.keys(focusedFamily.variants).length === 0 ||
																Boolean(focusedFamily.variants[opt.id]),
														).map((opt) => {
															const isSelected =
																focusedFamily.familyId === activeFamilyId &&
																reasoningEffort === opt.id;
															return (
																<button
																	key={opt.id}
																	type="button"
																	className={`${styles.popoverItem}${isSelected ? ` ${styles.popoverItemActive}` : ""}`}
																	onClick={() => {
																		handleSelectEffort(opt.id);
																		const targetId =
																			focusedFamily.variants[opt.id] ??
																			focusedFamily.defaultModelId;
																		setModel(targetId);
																		setModelMenuOpen(false);
																	}}
																>
																	<span>{opt.label}</span>
																	{isSelected ? <Check size={13} /> : null}
																</button>
															);
														})}
													</div>
												</div>
											) : null}
										</div>
									</PopoverContent>
								</Popover>
							</div>

							{running ? (
								<button
									type="button"
									className={styles.stopBtn}
									title="停止制作"
									aria-label="停止制作"
									onClick={() => void handleCancel()}
								>
									<Square size={11} fill="currentColor" />
								</button>
							) : (
								<button
									type="button"
									className={styles.sendBtn}
									disabled={!hasClips}
									title={
										selectedPreset
											? prompt.trim()
												? `按「${selectedPreset.name}」+ 补充描述开始制作`
												: `直接按「${selectedPreset.name}」开始制作`
											: prompt.trim()
												? "按当前描述开始制作"
												: "一键自由包装（无风格预设）"
									}
									aria-label="发送指令"
									onClick={() => void handleRunPackaging()}
								>
									<ArrowUp size={14} />
								</button>
							)}
						</div>
					</div>
				</div>
			</aside>

			<div
				role="separator"
				aria-orientation="vertical"
				aria-label="调整左侧对话栏宽度"
				className={`${styles.splitter}${draggingSplitter ? ` ${styles.splitterActive}` : ""}`}
				onPointerDown={handleStartResize}
			/>

			{/* ─── RIGHT: IMMERSIVE CINEMA STAGE ─── */}
			<main className={styles.stage}>
				<div className={styles.stageTopOverlay}>
					<div className={styles.stageMetaLeft}>
						{isLiveScenePreview ? (
							<>
								<span className={styles.liveDot} />
								<span>
									LIVE · {activeVersion?.label}
									{vfxState?.baseCut
										? ` · ${vfxState.baseCut.width}×${vfxState.baseCut.height}`
										: ""}
								</span>
							</>
						) : vfxState?.baseCut ? (
							<span>
								{vfxState.baseCut.width}×{vfxState.baseCut.height} · {vfxState.baseCut.fps}fps
							</span>
						) : null}
					</div>

					<div className={styles.stageCenterGroup}>
						<div className={styles.comparePill} role="tablist" aria-label="对比视图">
							<button
								type="button"
								role="tab"
								aria-selected={previewSource === "packaged"}
								className={`${styles.compareOption}${previewSource === "packaged" ? ` ${styles.compareOptionActive}` : ""}`}
								disabled={!activeVersion}
								onClick={() => switchPreviewSource("packaged")}
							>
								AI 特效版
							</button>
							<button
								type="button"
								role="tab"
								aria-selected={previewSource === "base"}
								className={`${styles.compareOption}${previewSource === "base" ? ` ${styles.compareOptionActive}` : ""}`}
								disabled={!vfxState?.baseCut}
								onClick={() => switchPreviewSource("base")}
							>
								原剪辑
							</button>
						</div>

						{currentMediaVersions.length > 0 || otherMediaVersions.length > 0 ? (
							<Popover open={versionMenuOpen} onOpenChange={setVersionMenuOpen}>
								<PopoverTrigger asChild>
									<button
										type="button"
										className={styles.versionPickerTrigger}
										title="查看与切换所有历史特效版本"
									>
										<span className={styles.versionPickerLabel}>
											{activeVersion
												? activeVersion.label
												: `版本 (${currentMediaVersions.length})`}
										</span>
										<ChevronDown size={12} color="var(--muted)" />
									</button>
								</PopoverTrigger>
								<PopoverContent
									align="center"
									side="bottom"
									sideOffset={8}
									animated={false}
									className="w-auto border-0 bg-transparent p-0 shadow-none"
								>
									<div className={styles.versionMenu}>
										<div className={styles.versionMenuHeader}>
											<span className={styles.versionMenuTitle}>
												版本历史 ({currentMediaVersions.length})
											</span>
											{otherMediaVersions.length > 0 ? (
												<div className={styles.versionMenuTabs}>
													<button
														type="button"
														className={`${styles.versionMenuTab}${!showOtherMediaVersions ? ` ${styles.versionMenuTabActive}` : ""}`}
														onClick={() => setShowOtherMediaVersions(false)}
													>
														当前视频 ({currentMediaVersions.length})
													</button>
													<button
														type="button"
														className={`${styles.versionMenuTab}${showOtherMediaVersions ? ` ${styles.versionMenuTabActive}` : ""}`}
														onClick={() => setShowOtherMediaVersions(true)}
													>
														旧素材 ({otherMediaVersions.length})
													</button>
												</div>
											) : null}
										</div>

										<div className={styles.versionMenuList}>
											{(showOtherMediaVersions
												? [...otherMediaVersions].reverse()
												: [...currentMediaVersions].reverse()
											).map((ver) => {
												const isActive =
													ver.id === activeVersion?.id && previewSource === "packaged";
												const isOldEdit =
													Boolean(vfxState?.currentEditFingerprint) &&
													ver.editFingerprint !== vfxState?.currentEditFingerprint;
												const desc = (
													extractVfxFeedback({ role: "user", content: ver.prompt }) ||
													ver.summary ||
													"特效版本"
												)
													.replace(/\s+/g, " ")
													.trim();
												return (
													<div
														key={ver.id}
														className={`${styles.versionMenuItem}${isActive ? ` ${styles.versionMenuItemActive}` : ""}`}
													>
														<button
															type="button"
															className={styles.versionMenuItemMain}
															onClick={() => {
																void handleSelectVersion(ver.id);
																setVersionMenuOpen(false);
															}}
														>
															<div className={styles.versionMenuItemTop}>
																<span className={styles.versionMenuItemLabel}>{ver.label}</span>
																<span className={styles.versionChipTag}>
																	{ver.kind === "scene" ? "LIVE" : "MP4"}
																</span>
																{isOldEdit ? (
																	<span
																		className={styles.versionChipTag}
																		style={{ color: "var(--warn)" }}
																	>
																		旧剪辑
																	</span>
																) : null}
																<span className={styles.versionMenuItemTime}>
																	{formatSessionTime(ver.createdAt)}
																</span>
															</div>
															<span className={styles.versionMenuItemDesc}>{desc}</span>
														</button>
														{isActive ? (
															<Check size={12} color="var(--accent)" className="shrink-0" />
														) : null}
														<button
															type="button"
															className={styles.sessionDeleteBtn}
															disabled={running}
															title={`删除 ${ver.label}`}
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
											})}
											{!showOtherMediaVersions && currentMediaVersions.length === 0 ? (
												<div className={styles.versionMenuEmpty}>当前视频还没有生成的特效版本</div>
											) : null}
										</div>
									</div>
								</PopoverContent>
							</Popover>
						) : null}
					</div>

					<div className={styles.stageActionsRight}>
						{activeVersion?.kind === "scene" ? (
							<select
								className={styles.stageIconBtn}
								aria-label="导出帧率策略"
								title="设置实时特效导出 MP4 目标帧率（默认跟随母带）"
								disabled={exporting}
								value={exportFpsPolicy}
								onChange={(e) => {
									const next = e.target.value as VfxExportFpsPolicy;
									setExportFpsPolicy(next);
									try {
										localStorage.setItem(EXPORT_FPS_POLICY_STORAGE_KEY, next);
									} catch {
										// ignore
									}
								}}
							>
								<option value="source">跟随母带 FPS</option>
								<option value="30">30 FPS</option>
								<option value="60">60 FPS</option>
							</select>
						) : null}
						<button
							type="button"
							className={`${styles.stageIconBtn}${annotateMode ? ` ${styles.stageAnnotateBtnActive}` : ""}`}
							disabled={!hasPlayableMedia || running}
							title={
								annotateMode
									? "退出画面标注模式 (Esc)"
									: "直接在视频画面上框选或打点，精准告诉 AI 修改哪里"
							}
							onClick={handleToggleAnnotateMode}
						>
							<PenTool size={12} />
							<span>
								{annotateMode
									? "标注中"
									: pendingAnnotations.length > 0
										? `标注 (${pendingAnnotations.length})`
										: "标注"}
							</span>
						</button>
						<button
							type="button"
							className={styles.stageIconBtn}
							disabled={!projectId}
							title="打开包装工作区文件夹"
							aria-label="打开包装工作区文件夹"
							onClick={() => void handleOpenWorkspace()}
						>
							<FolderOpen size={13} />
						</button>
					</div>
				</div>

				{/* Hero Canvas */}
				<div className={styles.viewport}>
					{isLiveScenePreview && liveSceneUrl ? (
						<div className={styles.viewportBounds}>
							<div
								className={styles.videoFrameBox}
								style={{ "--video-ar": String(videoAspectRatio) } as React.CSSProperties}
							>
								<iframe
									ref={iframeRef}
									key={liveSceneUrl}
									src={liveSceneUrl}
									title="AI 实时特效预览"
									className={styles.sceneIframe}
									style={{
										pointerEvents: draggingSplitter || annotateMode ? "none" : undefined,
									}}
									allow="autoplay"
								/>
								<VfxAnnotationOverlay
									active={annotateMode}
									currentTime={sceneTime}
									annotations={pendingAnnotations}
									onAddAnnotation={handleAddAnnotation}
									onRemoveAnnotation={handleRemoveAnnotation}
									onExitMode={() => setAnnotateMode(false)}
								/>
							</div>
						</div>
					) : activeVideoUrl ? (
						<div className={styles.viewportBounds}>
							<div
								className={styles.videoFrameBox}
								style={{ "--video-ar": String(videoAspectRatio) } as React.CSSProperties}
							>
								<video
									ref={videoRef}
									key={activeVideoUrl}
									src={activeVideoUrl}
									playsInline
									muted={sceneMuted}
									className={styles.mediaFrame}
									style={{ cursor: "pointer" }}
									onClick={handleTogglePlay}
									onPlay={() => setScenePlaying(true)}
									onPause={() => setScenePlaying(false)}
									onEnded={() => setScenePlaying(false)}
									onTimeUpdate={(e) => setSceneTime(e.currentTarget.currentTime)}
									onLoadedMetadata={(e) => {
										const vid = e.currentTarget;
										if (Number.isFinite(vid.duration) && vid.duration > 0) {
											setSceneDuration(vid.duration);
										}
										setScenePlaying(!vid.paused);
										if (pendingSeekRef.current !== null) {
											const targetT = Math.min(
												pendingSeekRef.current,
												vid.duration || pendingSeekRef.current,
											);
											vid.currentTime = targetT;
											setSceneTime(targetT);
											pendingSeekRef.current = null;
										}
									}}
								/>
								<VfxAnnotationOverlay
									active={annotateMode}
									currentTime={sceneTime}
									annotations={pendingAnnotations}
									onAddAnnotation={handleAddAnnotation}
									onRemoveAnnotation={handleRemoveAnnotation}
									onExitMode={() => setAnnotateMode(false)}
								/>
							</div>
						</div>
					) : (
						<div className={styles.emptyCanvas}>
							{loadingState || baking ? (
								<Loader2 size={20} className="animate-spin" color="var(--muted)" />
							) : null}
							<h3 className={styles.emptyCanvasTitle}>
								{hasClips ? "视频画布已就绪" : "请先在「编辑」中放入视频"}
							</h3>
							<p className={styles.emptyCanvasSub}>
								{hasClips
									? "在左侧发送指令即可实时预览 AI 特效，或先预览只读剪辑母带。"
									: "完成基础剪辑后，回到此舞台进行无损 AI 特效包装。"}
							</p>
							{hasClips ? (
								<button
									type="button"
									className={styles.stageIconBtn}
									disabled={baking || running}
									onClick={() => void handlePrepareBaseCut(false)}
								>
									<Play size={12} />
									{baking ? "正在生成母带…" : "加载原剪辑预览"}
								</button>
							) : null}
						</div>
					)}
				</div>

				{/* Unified Bottom Dock: Clean Custom Studio Transport Only */}
				{hasPlayableMedia ? (
					<div className={styles.bottomDock}>
						<div className={styles.transportPill}>
							<button
								type="button"
								className={styles.playBtn}
								title={scenePlaying ? "暂停（空格）" : "播放（空格）"}
								aria-label={scenePlaying ? "暂停" : "播放"}
								onClick={handleTogglePlay}
							>
								{scenePlaying ? <Pause size={12} /> : <Play size={12} />}
							</button>

							<div className={styles.scrubberWrap}>
								<input
									type="range"
									className={styles.scrubber}
									min={0}
									max={Math.max(0.1, totalDuration || 1)}
									step={0.03}
									value={Math.min(sceneTime, totalDuration || 1)}
									style={
										{
											"--scrubber-pct": `${totalDuration > 0 ? Math.min(100, (sceneTime / totalDuration) * 100) : 0}%`,
										} as React.CSSProperties
									}
									onChange={(e) => handleSeekPreview(Number(e.target.value))}
								/>
								{totalDuration > 0
									? pendingAnnotations.map((ann) => (
											<span
												key={`dot-${ann.id}`}
												className={styles.scrubberAnnDot}
												style={{ left: `${Math.min(100, (ann.timeSec / totalDuration) * 100)}%` }}
											/>
										))
									: null}
							</div>

							<span className={styles.timecode}>
								{formatTimecode(sceneTime)} / {formatTimecode(totalDuration)}
							</span>

							<button
								type="button"
								className={styles.ghostIconBtn}
								title={sceneMuted ? "取消静音（M）" : "静音（M）"}
								aria-label={sceneMuted ? "取消静音" : "静音"}
								onClick={handleToggleMute}
							>
								{sceneMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
							</button>
						</div>
					</div>
				) : null}
			</main>
			<VfxStylePresetsModal
				open={presetsModalOpen}
				presets={stylePresets}
				globalRules={globalRules}
				initialPresetId={selectedPresetId}
				chatFeedbackMessages={userHistoryMessages}
				historyFeedbackMessages={vfxState?.historyFeedbackMessages}
				engine={engine}
				model={model || undefined}
				onClose={() => setPresetsModalOpen(false)}
				onSavePresets={handleSavePresets}
			/>
		</div>
	);
}
