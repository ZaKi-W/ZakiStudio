import {
	ArrowRight,
	ArrowUp,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Copy,
	FlaskConical,
	FolderOpen,
	History,
	Loader2,
	MessageSquarePlus,
	Pause,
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
	loadVfxStylePresets,
	saveSelectedVfxStylePresetId,
	saveVfxStylePresets,
	serializeLiveRulesToPrompt,
	splitPromptToLiveRules,
	type VfxLiveRule,
	type VfxStylePreset,
} from "@/lib/ai-edition/store/vfxStylePresets";
import { nativeBridgeClient } from "@/native";
import type {
	AiEditionVfxEngineId,
	AiEditionVfxEvent,
	AiEditionVfxProjectState,
	AiEditionVfxToolLogEntry,
} from "@/native/contracts";
import { VfxChatMarkdown } from "./VfxChatMarkdown";
import { VfxDebugRulesPanel } from "./VfxDebugRulesPanel";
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
const RULES_WIDTH_STORAGE_KEY = "zakistudio.vfx.rulesWidthPx.v1";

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
	const [selectedPresetId, setSelectedPresetId] = useState<string | null>(() =>
		loadSelectedVfxStylePresetId(),
	);
	const [styleMenuOpen, setStyleMenuOpen] = useState(false);
	const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
	const [presetsModalOpen, setPresetsModalOpen] = useState(false);
	const [debugMode, setDebugMode] = useState(false);
	const [liveRules, setLiveRules] = useState<VfxLiveRule[]>(() => {
		const presets = loadVfxStylePresets();
		const selId = loadSelectedVfxStylePresetId();
		const sel = selId ? presets.find((p) => p.id === selId) : null;
		return sel ? splitPromptToLiveRules(sel.prompt) : [];
	});
	const [liveRulesDirty, setLiveRulesDirty] = useState(false);
	const [evaluatingRules, setEvaluatingRules] = useState(false);
	const [liveRulesNote, setLiveRulesNote] = useState<string | null>(null);
	const [railWidthPx, setRailWidthPx] = useState(() =>
		loadPersistedWidth(RAIL_WIDTH_STORAGE_KEY, 340, 260, 520),
	);
	const [rulesWidthPx, setRulesWidthPx] = useState(() =>
		loadPersistedWidth(RULES_WIDTH_STORAGE_KEY, 284, 220, 460),
	);
	const [draggingSplitter, setDraggingSplitter] = useState<"rail" | "rules" | null>(null);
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
	const evalSeqRef = useRef(0);
	const liveRulesRef = useRef<VfxLiveRule[]>(liveRules);
	liveRulesRef.current = liveRules;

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

			// If the user imported a new video or edited the timeline since the last bake,
			// automatically re-sync the read-only master and switch to clean "原剪辑" preview
			// so old VFX from the previous video never overlap the new footage.
			if (next.baseCutStale && hasClips && !next.running) {
				setBaking(true);
				setStageLabel("检测到剪辑已变更，正在自动同步最新原剪辑…");
				try {
					next = await nativeBridgeClient.aiEdition.vfxPrepareBaseCut(projectId, document, false);
					setVfxState(next);
					if (next.baseCut?.durationSec) setSceneDuration(next.baseCut.durationSec);
					toast.info("已自动同步最新剪辑母带");
				} catch (syncErr) {
					console.error("Failed to auto-sync VFX base cut:", syncErr);
				} finally {
					setBaking(false);
					setStageLabel("");
				}
			}

			if (hasMatchingCurrentEditVersion(next)) {
				setPreviewSource("packaged");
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

	const handleSelectPreset = useCallback(
		(id: string | null) => {
			setSelectedPresetId(id);
			saveSelectedVfxStylePresetId(id);
			evalSeqRef.current += 1;
			setEvaluatingRules(false);
			const nextPreset = id ? (stylePresets.find((p) => p.id === id) ?? null) : null;
			setLiveRules(nextPreset ? splitPromptToLiveRules(nextPreset.prompt) : []);
			setLiveRulesDirty(false);
			setLiveRulesNote(null);
		},
		[stylePresets],
	);

	const handleToggleDebugMode = useCallback(() => {
		setDebugMode((prev) => {
			const next = !prev;
			if (next && !liveRulesDirty) {
				setLiveRules(selectedPreset ? splitPromptToLiveRules(selectedPreset.prompt) : []);
				setLiveRulesNote(null);
			}
			return next;
		});
	}, [liveRulesDirty, selectedPreset]);

	const handleResetLiveRules = useCallback(() => {
		evalSeqRef.current += 1;
		setEvaluatingRules(false);
		setLiveRules(selectedPreset ? splitPromptToLiveRules(selectedPreset.prompt) : []);
		setLiveRulesDirty(false);
		setLiveRulesNote(null);
	}, [selectedPreset]);

	const userHistoryMessages = useMemo(
		() =>
			(vfxState?.messages ?? []).filter((m) => m.role === "user" && m.content.trim().length > 0),
		[vfxState?.messages],
	);

	const handleBackfillFromChat = useCallback(async () => {
		if (evaluatingRules || userHistoryMessages.length === 0) return;
		const recent = userHistoryMessages.slice(-20);
		const transcript = [
			"【以下是用户本次会话从早到晚的全部修改指令，请按时间顺序综合判定：后面的要求若推翻或修正前面的要求（如先加后删），只保留最终确认的偏好；过滤掉废话与仅针对单条视频的一次性细节，把长期风格规则补录到规则列表，并将互相冲突的规则标注为同一 conflictGroup】",
			...recent.map((m, idx) => `[第 ${idx + 1} 轮] ${m.content.trim().slice(0, 1200)}`),
		].join("\n\n");

		const evalSeq = ++evalSeqRef.current;
		setEvaluatingRules(true);
		setLiveRulesNote(`正在分析 ${recent.length} 条历史对话并补录规则…`);
		try {
			const evalRes = await nativeBridgeClient.aiEdition.vfxEvaluateLiveRules({
				presetName: selectedPreset?.name ?? "自由调试",
				currentRules: liveRulesRef.current,
				latestUserMessage: transcript,
				engine,
				model: model || undefined,
			});
			if (evalSeqRef.current !== evalSeq) return;
			if (!evalRes.success) {
				toast.error(evalRes.error || "从对话补录规则失败");
				setLiveRulesNote(null);
				return;
			}
			if (evalRes.changed) {
				setLiveRules(evalRes.rules);
				setLiveRulesDirty(true);
				toast.success("已从历史对话补录规则，请检查后点击保存");
			} else {
				toast.info(evalRes.note || "未在历史对话中发现需要新增或变更的长期规则");
			}
			setLiveRulesNote(evalRes.note || "历史对话补录完成");
		} catch (err) {
			if (evalSeqRef.current === evalSeq) {
				toast.error(err instanceof Error ? err.message : "从对话补录规则失败");
				setLiveRulesNote(null);
			}
		} finally {
			if (evalSeqRef.current === evalSeq) {
				setEvaluatingRules(false);
			}
		}
	}, [evaluatingRules, userHistoryMessages, selectedPreset?.name, engine, model]);

	const handleSaveLiveRules = useCallback(
		(newPresetName?: string) => {
			const nextPrompt = serializeLiveRulesToPrompt(liveRules);
			if (!nextPrompt) {
				toast.error("至少保留一条有效规则后再保存");
				return;
			}
			if (selectedPreset) {
				const updated = stylePresets.map((item) =>
					item.id === selectedPreset.id ? { ...item, prompt: nextPrompt } : item,
				);
				setStylePresets(updated);
				saveVfxStylePresets(updated);
				setLiveRules(splitPromptToLiveRules(nextPrompt));
				setLiveRulesDirty(false);
				setLiveRulesNote("已将最新规则保存到当前风格预设");
				toast.success(`已更新「${selectedPreset.name}」风格规则`);
				return;
			}
			const trimmedName = (newPresetName ?? "").trim();
			if (!trimmedName) return;
			const firstRule = liveRules.find((r) => r.status !== "removed" && r.text.trim())?.text ?? "";
			const created: VfxStylePreset = {
				id: `custom-${Date.now().toString(36)}`,
				name: trimmedName,
				summary: firstRule.slice(0, 38),
				prompt: nextPrompt,
				builtIn: false,
			};
			const updated = [...stylePresets, created];
			setStylePresets(updated);
			saveVfxStylePresets(updated);
			setSelectedPresetId(created.id);
			saveSelectedVfxStylePresetId(created.id);
			setLiveRules(splitPromptToLiveRules(nextPrompt));
			setLiveRulesDirty(false);
			setLiveRulesNote(`已存为新风格「${trimmedName}」`);
			toast.success(`已创建新风格预设「${trimmedName}」`);
		},
		[liveRules, selectedPreset, stylePresets],
	);

	const handleStartResize = useCallback(
		(target: "rail" | "rules", e: React.PointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			const startX = e.clientX;
			const startRail = railWidthPx;
			const startRules = rulesWidthPx;
			const totalWidth = rootRef.current?.getBoundingClientRect().width ?? window.innerWidth;
			const minStageWidth = 320;
			let latestWidth = target === "rail" ? startRail : startRules;

			setDraggingSplitter(target);
			window.document.body.style.cursor = "col-resize";
			window.document.body.style.userSelect = "none";

			const onMove = (ev: PointerEvent) => {
				const dx = ev.clientX - startX;
				if (target === "rail") {
					const maxRail = Math.min(540, totalWidth - (debugMode ? startRules : 0) - minStageWidth);
					latestWidth = Math.round(Math.max(260, Math.min(Math.max(260, maxRail), startRail + dx)));
					setRailWidthPx(latestWidth);
				} else {
					const maxRules = Math.min(480, totalWidth - startRail - minStageWidth);
					latestWidth = Math.round(
						Math.max(220, Math.min(Math.max(220, maxRules), startRules + dx)),
					);
					setRulesWidthPx(latestWidth);
				}
			};

			const onUp = () => {
				setDraggingSplitter(null);
				window.document.body.style.cursor = "";
				window.document.body.style.userSelect = "";
				try {
					localStorage.setItem(
						target === "rail" ? RAIL_WIDTH_STORAGE_KEY : RULES_WIDTH_STORAGE_KEY,
						String(latestWidth),
					);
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
		[railWidthPx, rulesWidthPx, debugMode],
	);

	const handleSavePresets = useCallback(
		(next: VfxStylePreset[], selectId?: string | null) => {
			setStylePresets(next);
			saveVfxStylePresets(next);
			if (selectId !== undefined) {
				const validSelect = selectId && next.some((p) => p.id === selectId) ? selectId : null;
				if (selectedPresetId && !next.some((p) => p.id === selectedPresetId)) {
					setSelectedPresetId(validSelect);
					saveSelectedVfxStylePresetId(validSelect);
				}
			}
			// Refresh live rules if currently viewing a preset that was edited in modal
			if (selectedPresetId && !liveRulesDirty) {
				const refreshed = next.find((p) => p.id === selectedPresetId);
				if (refreshed) setLiveRules(splitPromptToLiveRules(refreshed.prompt));
			}
			toast.success("风格预设已保存");
		},
		[selectedPresetId, liveRulesDirty],
	);

	const handleRunPackaging = useCallback(
		async (overrideInput?: string, overridePreset?: VfxStylePreset | null) => {
			const effectivePreset = overridePreset !== undefined ? overridePreset : selectedPreset;
			const rawInput = overrideInput !== undefined ? overrideInput : prompt;
			const trimmedInput = rawInput.trim();
			const isFollowUpEdit =
				overridePreset === undefined &&
				Boolean(trimmedInput) &&
				(vfxState?.messages.length ?? 0) > 0;

			// For follow-up adjustments inside an ongoing session, send the user's surgical
			// instruction directly instead of re-wrapping the entire preset prompt every turn.
			const composed = isFollowUpEdit
				? {
						prompt: trimmedInput,
						displayMessage: trimmedInput,
						freeformMode: !effectivePreset,
					}
				: composeVfxPrompt(effectivePreset, rawInput);

			if (!composed.prompt || !projectId || !document || running) return;
			if (!hasClips) {
				toast.error("时间轴为空，请先在「编辑」阶段剪辑视频。");
				return;
			}

			// In Debug Mode, evaluate whether the user's latest adjustment should add/remove
			// durable style rules or highlight conflicts — runs in parallel so it never blocks video edits.
			if (debugMode && trimmedInput) {
				const evalSeq = ++evalSeqRef.current;
				setEvaluatingRules(true);
				setLiveRulesNote("正在后台分析本轮对话对风格规则的影响…");
				void nativeBridgeClient.aiEdition
					.vfxEvaluateLiveRules({
						presetName: effectivePreset?.name ?? "自由调试",
						currentRules: liveRulesRef.current,
						latestUserMessage: trimmedInput,
						engine,
						model: model || undefined,
					})
					.then((evalRes) => {
						if (evalSeqRef.current !== evalSeq) return;
						if (evalRes.success) {
							if (evalRes.changed) {
								setLiveRules(evalRes.rules);
								setLiveRulesDirty(true);
								toast.success("调试面板已自动更新规则");
							}
							setLiveRulesNote(
								evalRes.note ||
									(evalRes.changed ? "已根据本轮指令更新规则" : "本轮指令未产生新的长期规则变更"),
							);
						} else {
							setLiveRulesNote(`规则判定失败：${evalRes.error || "未知错误"}`);
						}
					})
					.catch((err) => {
						if (evalSeqRef.current === evalSeq) {
							setLiveRulesNote(`规则判定出错：${err instanceof Error ? err.message : String(err)}`);
						}
					})
					.finally(() => {
						if (evalSeqRef.current === evalSeq) {
							setEvaluatingRules(false);
						}
					});
			}

			const seq = ++runSeqRef.current;
			setRunning(true);
			userScrolledUpRef.current = false;
			setPendingUserPrompt(composed.displayMessage);
			setLiveThinking("");
			setLiveText("");
			setLiveTools([]);
			setStageLabel(
				isFollowUpEdit
					? "正在根据你的指令局部调整特效…"
					: effectivePreset
						? `正在按「${effectivePreset.name}」风格编写特效…`
						: "正在分析视频并自由创作特效…",
			);
			if (overrideInput === undefined) setPrompt("");

			try {
				const res = await nativeBridgeClient.aiEdition.vfxRun({
					projectId,
					document,
					prompt: composed.prompt,
					engine,
					model: model || undefined,
					reasoningEffort,
					freeformMode: composed.freeformMode,
				});
				if (runSeqRef.current !== seq) {
					setVfxState(res.state);
					return;
				}
				setVfxState(res.state);
				if (res.version) {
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
			prompt,
			vfxState?.messages.length,
			debugMode,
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
	}, [projectId, activeVersion, exporting, document?.project.title]);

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
			const clamped = Math.max(0, seconds);
			if (isLiveScenePreview) {
				setSceneTime(clamped);
				sendToScene({ type: "seek", time: clamped });
			} else if (videoRef.current) {
				videoRef.current.currentTime = Math.min(clamped, videoRef.current.duration || clamped);
			}
		},
		[isLiveScenePreview, sendToScene],
	);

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
						<button
							type="button"
							role="switch"
							aria-checked={debugMode}
							className={`${styles.debugSwitchBtn}${debugMode ? ` ${styles.debugSwitchBtnOn}` : ""}`}
							title="开启/关闭风格调试模式：展开规则面板，对话中自动判定规则增删与冲突"
							onClick={handleToggleDebugMode}
						>
							<FlaskConical size={11} />
							<span>{debugMode ? "调试中" : "调试"}</span>
						</button>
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
										<span className={styles.quickRowHint}>
											零提示词干涉，完全交由 AI 原生审美发挥
										</span>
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
										setPrompt(lastUser.content);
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
				className={`${styles.splitter}${draggingSplitter === "rail" ? ` ${styles.splitterActive}` : ""}`}
				onPointerDown={(e) => handleStartResize("rail", e)}
			/>

			{debugMode ? (
				<>
					<VfxDebugRulesPanel
						widthPx={rulesWidthPx}
						preset={selectedPreset}
						rules={liveRules}
						evaluating={evaluatingRules}
						lastNote={liveRulesNote}
						dirty={liveRulesDirty}
						canBackfillFromChat={userHistoryMessages.length > 0}
						onBackfillFromChat={() => void handleBackfillFromChat()}
						onChangeRules={(next) => {
							setLiveRules(next);
							setLiveRulesDirty(true);
						}}
						onReset={handleResetLiveRules}
						onSaveToPreset={handleSaveLiveRules}
					/>
					<div
						role="separator"
						aria-orientation="vertical"
						aria-label="调整规则面板宽度"
						className={`${styles.splitter}${draggingSplitter === "rules" ? ` ${styles.splitterActive}` : ""}`}
						onPointerDown={(e) => handleStartResize("rules", e)}
					/>
				</>
			) : null}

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

					<div className={styles.comparePill} role="tablist" aria-label="对比视图">
						<button
							type="button"
							role="tab"
							aria-selected={previewSource === "packaged"}
							className={`${styles.compareOption}${previewSource === "packaged" ? ` ${styles.compareOptionActive}` : ""}`}
							disabled={!activeVersion}
							onClick={() => switchPreviewSource("packaged")}
						>
							AI 特效版{activeVersion ? ` ${activeVersion.label}` : ""}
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

					<div className={styles.stageActionsRight}>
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
										pointerEvents: draggingSplitter ? "none" : undefined,
									}}
									allow="autoplay"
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
									controls
									playsInline
									className={styles.mediaFrame}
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

				{/* Unified Bottom Dock: Transport (when in live scene) + Version Pills */}
				{(isLiveScenePreview || (vfxState && vfxState.versions.length > 0)) && (
					<div className={styles.bottomDock}>
						{isLiveScenePreview ? (
							<div className={styles.transportPill}>
								<button
									type="button"
									className={styles.playBtn}
									aria-label={scenePlaying ? "暂停" : "播放"}
									onClick={() => {
										const next = !scenePlaying;
										setScenePlaying(next);
										sendToScene({ type: next ? "play" : "pause" });
									}}
								>
									{scenePlaying ? <Pause size={12} /> : <Play size={12} />}
								</button>

								<input
									type="range"
									className={styles.scrubber}
									min={0}
									max={Math.max(0.1, totalDuration || 1)}
									step={0.03}
									value={Math.min(sceneTime, totalDuration || 1)}
									onChange={(e) => {
										const nextT = Number(e.target.value);
										setSceneTime(nextT);
										sendToScene({ type: "seek", time: nextT });
									}}
								/>

								<span className={styles.timecode}>
									{formatTimecode(sceneTime)} / {formatTimecode(totalDuration)}
								</span>

								<button
									type="button"
									className={styles.ghostIconBtn}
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
						) : null}

						{vfxState && vfxState.versions.length > 0 ? (
							<div className={styles.versionRow}>
								{vfxState.versions.map((ver) => {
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
											<span>{ver.label}</span>
											<span className={styles.versionChipTag}>
												{ver.kind === "scene" ? "LIVE" : "MP4"}
											</span>
											{isOldEdit ? (
												<span className={styles.versionChipTag} style={{ color: "var(--warn)" }}>
													旧剪辑
												</span>
											) : null}
											<button
												type="button"
												className={styles.versionDelete}
												title={`删除 ${ver.label}`}
												aria-label={`删除 ${ver.label}`}
												onClick={(e) => {
													e.stopPropagation();
													void handleDeleteVersion(ver.id);
												}}
											>
												<X size={10} />
											</button>
										</div>
									);
								})}
							</div>
						) : null}
					</div>
				)}
			</main>
			<VfxStylePresetsModal
				open={presetsModalOpen}
				presets={stylePresets}
				initialPresetId={selectedPresetId}
				onClose={() => setPresetsModalOpen(false)}
				onSavePresets={handleSavePresets}
			/>
		</div>
	);
}
