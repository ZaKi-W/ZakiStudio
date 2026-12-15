import {
	AlertCircle,
	ArrowLeft,
	ArrowUp,
	Check,
	ChevronDown,
	Clock,
	Copy,
	Film,
	Loader2,
	MessageSquare,
	Minimize2,
	Pencil,
	Plus,
	RotateCcw,
	Search,
	Settings,
	ShieldCheck,
	Sparkles,
	Trash2,
	Wrench,
	X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { useScopedT } from "@/contexts/I18nContext";
import { type AxcutAsset, ensureDocument } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import {
	useAssetTranscriptions,
	useTranscriptionStore,
} from "@/lib/ai-edition/store/transcriptionStore";
import { useChatPromptBus } from "@/lib/ai-edition/store/useChatPromptBus";
import { splitRoundedTime } from "@/lib/ai-edition/timeline/format";
import type { AssetTranscriptionView } from "@/lib/ai-edition/transcription/status";
import { nativeBridgeClient } from "@/native/client";
import type {
	AiEditionChatEvent,
	AiEditionLlmConfig,
	AiEditionToolCallSummary,
} from "@/native/contracts";
import { formatBytes } from "@/utils/formatBytes";
import {
	getReasoningEffortLabel,
	getReasoningEffortOptions,
	PROVIDER_DEFINITIONS,
	type ReasoningEffort,
} from "../../../electron/ai-edition/provider-registry";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatQuickActions } from "./ChatQuickActions";
import { ChatWelcome } from "./ChatWelcome";
import { canSendChat } from "./chatAvailability";
import { computeBudget } from "./chatBudget";
import { ChatHistoryModal, SourceTranscriptModal } from "./Modals";
import styles from "./NewEditorShell.module.css";
import { ProviderSettings } from "./ProviderSettings";
import { TranscriptionStatusDot } from "./TranscriptionStatus";

export type LeftTab = "chat" | "media";

const THUMB_PALETTE = ["thumbRed", "thumbGreen", "thumbAmber", "thumbCyan"] as const;

// `h:mm:ss.t`, hours always shown — a third shape, so it formats itself rather
// than calling into format.ts. It shares `splitRoundedTime` because the carry is
// the part that must not be re-derived: deriving the minute field from the raw
// value while the second field rounded is what rendered `0:00:60.0`.
function formatTimecode(sec: number | undefined): string {
	if (!sec || !Number.isFinite(sec)) return "0:00:00.0";
	const { totalMinutes, seconds } = splitRoundedTime(sec);
	const h = Math.floor(totalMinutes / 60);
	const m = totalMinutes % 60;
	// padStart(4), not (3): "5.0" is already 3 chars, so a single-digit second
	// rendered as `0:00:5.0` instead of `0:00:05.0`.
	return `${h}:${m.toString().padStart(2, "0")}:${seconds.toFixed(1).padStart(4, "0")}`;
}

function basename(path: string): string {
	return path.split(/[\\/]/).pop() ?? path;
}

function MediaList({
	assets,
	onOpenTranscript,
	transcriptions,
}: {
	assets: AxcutAsset[];
	onOpenTranscript?: (asset: AxcutAsset) => void;
	/** Per-asset transcription state, keyed by asset id (see transcriptionStore). */
	transcriptions: Record<string, AssetTranscriptionView>;
}) {
	const t = useScopedT("editor");
	if (assets.length === 0) {
		return (
			<p
				style={{
					font: "400 12px var(--font-body)",
					color: "var(--muted)",
					padding: "16px var(--sp-4)",
					textAlign: "center",
					lineHeight: 1.5,
				}}
			>
				{t("leftPanel.emptyHint")}
			</p>
		);
	}
	return (
		<ul className={styles.mediaList}>
			{assets.map((asset, i) => {
				const label = asset.label || basename(asset.originalPath);
				const tc = formatTimecode(asset.durationSec);
				const size = formatBytes(asset.sizeBytes);
				const palette = THUMB_PALETTE[i % THUMB_PALETTE.length];
				const transcription = transcriptions[asset.id] ?? {
					assetId: asset.id,
					status: "idle" as const,
				};

				return (
					<li
						className={styles.mediaCard}
						key={asset.id}
						title={asset.originalPath}
						draggable
						onDragStart={(e) => {
							e.dataTransfer.setData("application/x-axcut-asset", asset.id);
							e.dataTransfer.effectAllowed = "copy";
						}}
					>
						<button
							type="button"
							style={{
								display: "flex",
								flexDirection: "column",
								border: 0,
								background: "none",
								padding: 0,
								cursor: "pointer",
								font: "inherit",
								textAlign: "left",
								width: "100%",
							}}
							onClick={() => onOpenTranscript?.(asset)}
						>
							<div className={`${styles.thumb} ${styles[palette]}`} aria-hidden>
								<Film size={22} />
							</div>
							<div className={styles.mediaMeta}>
								<div className={styles.name}>{label}</div>
								<div className={styles.row}>
									<TranscriptionStatusDot view={transcription} />
									<span className={styles.timecode}>{tc}</span>
									<span className={styles.size}>{size}</span>
								</div>
							</div>
						</button>
					</li>
				);
			})}
		</ul>
	);
}

export function MediaPane() {
	const t = useScopedT("editor");
	const projectId = useProjectStore((s) => s.projectId);
	const document = useProjectStore((s) => s.document);
	const addAsset = useProjectStore((s) => s.addAsset);
	// Transcripts land on their own (transcriptionStore's background pass); the
	// pane reports where each one is at and offers a per-asset re-run.
	const transcriptions = useAssetTranscriptions();
	const requestTranscription = useTranscriptionStore((s) => s.request);
	const [query, setQuery] = useState("");
	const [busy, setBusy] = useState(false);
	const [srcTranscriptAsset, setSrcTranscriptAsset] = useState<AxcutAsset | null>(null);
	const selectedTranscription = srcTranscriptAsset
		? transcriptions[srcTranscriptAsset.id]
		: undefined;

	const handleImport = async () => {
		if (!projectId) {
			toast.error(t("mediaStage.openProjectFirst"));
			return;
		}
		const picker = await window.electronAPI?.openVideoFilePicker();
		if (!picker?.success || !picker.path) return;
		setBusy(true);
		try {
			const label = picker.name || basename(picker.path);
			await addAsset(picker.path, label);
			toast.success(t("mediaStage.added", { label }));
		} catch (err) {
			toast.error(t("mediaStage.couldNotAddAsset"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setBusy(false);
		}
	};

	const filtered = (document?.assets ?? []).filter((a) => {
		if (!query) return true;
		const text = `${a.label} ${a.originalPath}`.toLowerCase();
		return text.includes(query.toLowerCase());
	});

	return (
		<aside className={styles.panel}>
			<header className={styles.panelHead}>
				<h2>{t("leftPanel.mediaTitle")}</h2>
			</header>
			<div style={{ padding: "10px var(--sp-3) 8px" }}>
				<div
					style={{
						display: "flex",
						alignItems: "center",
						gap: 8,
						padding: "6px 10px",
						background: "var(--surface-warm)",
						border: "1px solid var(--border-soft)",
						borderRadius: "var(--r-md)",
						color: "var(--meta)",
					}}
				>
					<Search size={14} />
					<input
						type="text"
						placeholder={t("leftPanel.searchPlaceholder")}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						style={{
							flex: 1,
							border: 0,
							background: "transparent",
							outline: "none",
							font: "13px var(--font-body)",
							color: "var(--fg)",
						}}
					/>
					{query ? (
						<button
							type="button"
							onClick={() => setQuery("")}
							aria-label={t("leftPanel.clearSearch")}
							style={{
								background: "transparent",
								border: 0,
								color: "var(--meta)",
								cursor: "pointer",
							}}
						>
							<X size={12} />
						</button>
					) : null}
				</div>
			</div>
			<div className={styles.panelBody} style={{ padding: "4px var(--sp-3) 8px" }}>
				<MediaList
					assets={filtered}
					onOpenTranscript={setSrcTranscriptAsset}
					transcriptions={transcriptions}
				/>
			</div>
			<button
				type="button"
				className={styles.importBtn}
				onClick={handleImport}
				disabled={!projectId || busy}
			>
				<Plus size={14} />
				{t("mediaStage.importMedia")}
			</button>
			{document?.transcript ? (
				<div
					style={{
						margin: "0 var(--sp-3) 8px",
						padding: "6px 10px",
						borderRadius: 999,
						background: "var(--success-soft)",
						color: "var(--success)",
						font: "500 11px/1 var(--font-mono)",
						letterSpacing: "0.04em",
						display: "inline-flex",
						alignItems: "center",
						gap: 6,
					}}
				>
					<span
						style={{
							width: 6,
							height: 6,
							borderRadius: "50%",
							background: "var(--success)",
						}}
					/>
					{t("leftPanel.transcriptReadyBadge")}
				</div>
			) : null}
			<SourceTranscriptModal
				open={srcTranscriptAsset !== null}
				onClose={() => setSrcTranscriptAsset(null)}
				assetLabel={srcTranscriptAsset?.label ?? ""}
				assetPath={srcTranscriptAsset?.originalPath ?? ""}
				tcFormatted={formatTimecode(srcTranscriptAsset?.durationSec)}
				transcript={
					srcTranscriptAsset && document?.transcripts
						? (document.transcripts.find((t) => t.assetId === srcTranscriptAsset.id) ?? null)
						: null
				}
				isTranscribing={
					selectedTranscription?.status === "running" || selectedTranscription?.status === "queued"
				}
				isFailed={selectedTranscription?.status === "failed"}
				failureMessage={
					selectedTranscription?.failure
						? selectedTranscription.failure.kind === "error"
							? selectedTranscription.failure.message
							: t("mediaStage.noAudioTrackHint")
						: undefined
				}
				onRegenerate={(language) => {
					if (!srcTranscriptAsset) return Promise.resolve();
					return requestTranscription(srcTranscriptAsset.id, language);
				}}
			/>
		</aside>
	);
}

export function LeftPanel({ active }: { active: LeftTab }) {
	return active === "chat" ? <ChatStripPanel /> : <MediaPane />;
}

interface ChatDisplayMessage {
	id?: string;
	role: string;
	content: string;
	time?: string;
	toolCalls?: AiEditionToolCallSummary[];
	// ponytail: axcut parity — non-null on user messages that have a
	// rewind-able document snapshot, so the per-message ↩ button shows.
	checkpointId?: string | null;
	// ponytail: when an assistant message carries the model's reasoning trace
	// (Anthropic/MiniMax thinking), the chat renders it as a collapsible block
	// above the answer. Ephemeral — only present for the turn that streamed it;
	// reloading a session won't show past traces.
	thinking?: string;
}

// Quick-access model picker anchored to the composer's model pill — mirrors
// axcut's LlmPopover in "models"/"providers" mode (a lightweight popover, not
// the full AI-settings modal). "Provider settings…" in the providers screen
// is the escape hatch into that full modal (same one the header gear opens),
// matching axcut's `openProviderSettings` from its popover's providers screen.
function ModelQuickPopover({
	anchorRect,
	llmConfig,
	connectedProviders,
	onClose,
	onConfigChange,
	onOpenFullSettings,
}: {
	anchorRect: { left: number; bottom: number; maxHeight: number };
	llmConfig: AiEditionLlmConfig;
	connectedProviders: string[];
	onClose: () => void;
	onConfigChange: () => void;
	onOpenFullSettings: () => void;
}) {
	const t = useScopedT("editor");
	const tc = useScopedT("common");
	const [screen, setScreen] = useState<"models" | "providers">("models");
	const [browseProviderId, setBrowseProviderId] = useState(llmConfig.provider);
	const [models, setModels] = useState<string[]>([]);
	const [modelsLoading, setModelsLoading] = useState(false);
	const [modelsError, setModelsError] = useState<string | null>(null);
	const [search, setSearch] = useState("");
	const [busy, setBusy] = useState(false);

	const browseDef = PROVIDER_DEFINITIONS.find((d) => d.id === browseProviderId);

	useEffect(() => {
		if (screen !== "models" || !browseProviderId) return;
		let cancelled = false;
		setModelsLoading(true);
		setModelsError(null);
		void nativeBridgeClient.aiEdition
			.llmListProviderModels(browseProviderId)
			.then((result) => {
				if (cancelled) return;
				setModels(result.models);
				setModelsError(result.error ?? null);
			})
			.catch((err) => {
				if (cancelled) return;
				setModels([]);
				setModelsError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setModelsLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [screen, browseProviderId]);

	const selectModel = async (nextModel: string) => {
		setBusy(true);
		try {
			const result = await nativeBridgeClient.aiEdition.llmSetConfig({
				...llmConfig,
				provider: browseProviderId,
				model: nextModel,
				proofreadModel:
					browseProviderId === llmConfig?.provider ? llmConfig?.proofreadModel : undefined,
			});
			if (result.success) {
				onConfigChange();
				onClose();
			} else {
				setModelsError(result.error ?? t("chat.selectModelFailed"));
			}
		} finally {
			setBusy(false);
		}
	};

	const filteredModels = search.trim()
		? models.filter((candidate) => candidate.toLowerCase().includes(search.trim().toLowerCase()))
		: models;

	return createPortal(
		<div
			role="dialog"
			aria-modal="true"
			style={{ position: "fixed", inset: 0, zIndex: 999 }}
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<section
				style={{
					position: "fixed",
					left: anchorRect.left,
					bottom: anchorRect.bottom,
					width: 320,
					maxHeight: anchorRect.maxHeight,
					display: "flex",
					flexDirection: "column",
					background: "var(--surface)",
					border: "1px solid var(--border)",
					borderRadius: "var(--r-md)",
					boxShadow: "var(--elev-pop)",
					zIndex: 1000,
					overflow: "hidden",
				}}
			>
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						padding: "10px 12px",
						borderBottom: "1px solid var(--border-soft)",
					}}
				>
					<button
						type="button"
						onClick={() => setScreen(screen === "models" ? "providers" : "models")}
						style={{
							display: "flex",
							alignItems: "center",
							gap: 6,
							background: "transparent",
							border: "none",
							color: "var(--fg-2)",
							cursor: "pointer",
							fontSize: 12.5,
							padding: 0,
						}}
					>
						<ArrowLeft size={14} />
						{screen === "models" ? t("chat.changeProvider") : t("chat.back")}
					</button>
					<button
						type="button"
						onClick={onClose}
						aria-label={tc("actions.close")}
						style={{
							background: "transparent",
							border: "none",
							color: "var(--muted)",
							cursor: "pointer",
							padding: 0,
						}}
					>
						<X size={14} />
					</button>
				</div>
				<div style={{ overflowY: "auto", padding: 10, minHeight: 0, flex: 1 }}>
					{screen === "models" ? (
						<>
							<div style={{ marginBottom: 8 }}>
								<div style={{ fontWeight: 600, fontSize: 13 }}>
									{browseDef?.label ?? browseProviderId}
								</div>
								<div style={{ fontSize: 11.5, color: "var(--muted)" }}>
									{t("chat.currentModel")}{" "}
									{browseProviderId === llmConfig.provider
										? llmConfig.model
										: (browseDef?.defaultModel ?? t("chat.notSelected"))}
								</div>
							</div>
							<input
								value={search}
								onChange={(e) => setSearch(e.target.value)}
								placeholder={modelsLoading ? t("chat.loadingModels") : t("chat.searchModels")}
								disabled={modelsLoading || !models.length}
								style={{
									width: "100%",
									padding: "6px 8px",
									marginBottom: 8,
									borderRadius: "var(--r-sm)",
									border: "1px solid var(--border)",
									background: "var(--bg)",
									color: "var(--fg)",
								}}
							/>
							{!models.length ? (
								<div style={{ fontSize: 12, color: "var(--muted)", padding: "8px 0" }}>
									{modelsLoading
										? t("chat.loadingModels")
										: modelsError
											? t("chat.fetchModelsFailed", { error: modelsError })
											: t("chat.noModelsAvailable")}
								</div>
							) : (
								<div>
									{filteredModels.map((candidate) => (
										<button
											key={candidate}
											type="button"
											disabled={busy}
											onClick={() => void selectModel(candidate)}
											style={{
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												width: "100%",
												padding: "7px 8px",
												border: "none",
												borderRadius: "var(--r-sm)",
												background:
													candidate === llmConfig.model && browseProviderId === llmConfig.provider
														? "var(--surface-3)"
														: "transparent",
												color: "var(--fg)",
												cursor: "pointer",
												fontSize: 12.5,
												marginBottom: 2,
											}}
										>
											{candidate}
											{candidate === llmConfig.model && browseProviderId === llmConfig.provider ? (
												<Check size={12} />
											) : null}
										</button>
									))}
									{filteredModels.length === 0 ? (
										<div style={{ fontSize: 12, color: "var(--muted)" }}>
											{t("chat.noModelsMatch")}
										</div>
									) : null}
								</div>
							)}
						</>
					) : (
						<>
							{connectedProviders.map((providerId) => {
								const def = PROVIDER_DEFINITIONS.find((d) => d.id === providerId);
								if (!def) return null;
								return (
									<button
										key={providerId}
										type="button"
										onClick={() => {
											setBrowseProviderId(providerId);
											setScreen("models");
										}}
										style={{
											display: "flex",
											flexDirection: "column",
											alignItems: "flex-start",
											width: "100%",
											padding: "8px 10px",
											border: "none",
											borderRadius: "var(--r-sm)",
											background:
												providerId === browseProviderId ? "var(--surface-3)" : "transparent",
											color: "var(--fg)",
											cursor: "pointer",
											marginBottom: 4,
										}}
									>
										<strong style={{ fontSize: 12.5 }}>{def.label}</strong>
										<span style={{ fontSize: 11, color: "var(--muted)" }}>
											{providerId === llmConfig.provider ? llmConfig.model : def.defaultModel}
										</span>
									</button>
								);
							})}
							{connectedProviders.length === 0 ? (
								<div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 8 }}>
									{t("chat.noProvidersConnected")}
								</div>
							) : null}
							<button
								type="button"
								onClick={() => {
									onClose();
									onOpenFullSettings();
								}}
								style={{
									display: "flex",
									alignItems: "center",
									gap: 6,
									width: "100%",
									padding: "8px 10px",
									border: "1px solid var(--border-soft)",
									borderRadius: "var(--r-sm)",
									background: "transparent",
									color: "var(--fg-2)",
									cursor: "pointer",
									marginTop: 6,
								}}
							>
								{t("chat.providerSettings")}
							</button>
						</>
					)}
				</div>
			</section>
		</div>,
		document.body,
	);
}

// ponytail: collapsible block that renders a model's reasoning trace (the
// streaming text from Anthropic/MiniMax `thinking` blocks). Default state is
// the last ~240 chars of the trace, clamped to two lines — the latest
// reasoning the model produced. Clicking the header toggles into "solid" mode
// (full text, scrollable). Used both while the reasoning is still streaming
// (so the user sees the model is alive) and on the completed message (so the
// trace is still there to revisit, collapsed by default).
const THINKING_PREVIEW_TAIL_CHARS = 240;
function ThinkingBlock({
	text,
	expanded,
	onToggle,
	label,
}: {
	text: string;
	expanded: boolean;
	onToggle: () => void;
	label: string;
}) {
	const preview =
		text.length > THINKING_PREVIEW_TAIL_CHARS
			? `…${text.slice(-THINKING_PREVIEW_TAIL_CHARS)}`
			: text;
	return (
		<button
			type="button"
			onClick={onToggle}
			aria-expanded={expanded}
			style={{
				display: "block",
				width: "100%",
				textAlign: "left",
				background: "transparent",
				border: "1px solid var(--border-soft)",
				borderRadius: "var(--r-sm)",
				padding: "6px 8px",
				marginBottom: 4,
				color: expanded ? "var(--fg-2)" : "var(--muted)",
				font: "400 11px/1.5 var(--font-body)",
				cursor: "pointer",
			}}
		>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					gap: 4,
					marginBottom: expanded ? 4 : 0,
					color: "var(--muted)",
					font: "500 10px/1 var(--font-mono)",
				}}
			>
				<svg
					width={10}
					height={10}
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					style={{
						transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
						transition: "transform 120ms ease",
						flex: "0 0 auto",
					}}
					aria-hidden="true"
				>
					<polyline points="9 6 15 12 9 18" />
				</svg>
				<span>{label}</span>
			</div>
			{expanded ? (
				<div
					style={{
						maxHeight: 220,
						overflow: "auto",
						whiteSpace: "pre-wrap",
						wordBreak: "break-word",
						font: "400 11px/1.5 var(--font-mono)",
					}}
				>
					{text}
				</div>
			) : (
				<div
					style={{
						display: "-webkit-box",
						WebkitLineClamp: 2,
						WebkitBoxOrient: "vertical",
						overflow: "hidden",
						whiteSpace: "pre-wrap",
						wordBreak: "break-word",
					}}
				>
					{preview}
				</div>
			)}
		</button>
	);
}

function ChatStripPanel() {
	const t = useScopedT("editor");
	const tc = useScopedT("common");
	// The Auto-enhance confirmation is timeline-owned copy, fired from here —
	// see the prompt-bus effect below.
	const tTimeline = useScopedT("timeline");
	const projectId = useProjectStore((s) => s.projectId);
	const [messages, setMessages] = useState<ChatDisplayMessage[]>([]);
	const [input, setInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [llmConfig, setLlmConfig] = useState<AiEditionLlmConfig | null>(null);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [chatsOpen, setChatsOpen] = useState(false);
	const [sessions, setSessions] = useState<
		Array<{ id: string; title: string; messageCount: number; createdAt: string }>
	>([]);
	const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
	// Mirror in a ref so refreshSessions can read the current selection without
	// listing activeSessionId in its deps — otherwise refreshSessions is recreated
	// on every selection change, which re-runs the project effect below (with
	// preferFirst=true) and forces the selection back to list[0]. That feedback
	// loop is what made "new conversation" jump to the oldest chat instead of the
	// freshly-created empty one.
	const activeSessionIdRef = useRef<string | null>(activeSessionId);
	activeSessionIdRef.current = activeSessionId;
	const scrollRef = useRef<HTMLDivElement | null>(null);
	// ponytail: live reasoning trace for the in-flight turn. Reset at send()
	// start; deltas append through the chat-event subscription; once the run
	// resolves we copy it onto the assistant message and clear it.
	const [thinkingText, setThinkingText] = useState("");
	const [thinkingExpanded, setThinkingExpanded] = useState(false);
	// sessionId of the in-flight run — late events for prior runs (or for
	// other windows) are ignored so a stale stream can't pollute the new turn.
	const thinkingRunSessionRef = useRef<string | null>(null);
	// Per-message expand state for completed turns. Using a Set keeps the
	// default-collapsed preview lightweight and the click-to-expand obvious.
	const [thinkingExpandedIds, setThinkingExpandedIds] = useState<Set<string>>(() => new Set());
	const [liveTools, setLiveTools] = useState<
		Array<{ name: string; status: "running" | "done" | "error"; summary?: string }>
	>([]);
	const [editsToggleBusy, setEditsToggleBusy] = useState(false);
	const [reasoningOpen, setReasoningOpen] = useState(false);
	const reasoningButtonRef = useRef<HTMLButtonElement | null>(null);
	const [reasoningMenuRect, setReasoningMenuRect] = useState<{
		left: number;
		bottom: number;
	} | null>(null);
	const [reasoningBusy, setReasoningBusy] = useState(false);
	// null until the first llmGetSnapshot() lands: "unknown", not "none".
	const [connectedProviders, setConnectedProviders] = useState<string[] | null>(null);
	// unknown ≠ none; see chatAvailability.ts.
	const canChat = canSendChat(llmConfig, connectedProviders);
	const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
	const modelButtonRef = useRef<HTMLButtonElement | null>(null);
	const [modelPopoverRect, setModelPopoverRect] = useState<{
		left: number;
		bottom: number;
		maxHeight: number;
	} | null>(null);

	const refreshLlm = useCallback(async () => {
		try {
			const snap = await nativeBridgeClient.aiEdition.llmGetSnapshot();
			setLlmConfig(snap.config);
			setConnectedProviders(snap.connectedProviders);
		} catch {
			// ponytail: silent
		}
	}, []);

	const refreshSessions = useCallback(async (pid: string, preferFirst = false) => {
		try {
			const list = await nativeBridgeClient.aiEdition.chatListSessions(pid);
			setSessions(list);
			if (list.length === 0) {
				setActiveSessionId(null);
				setMessages([]);
				return;
			}
			if (preferFirst || !list.some((s) => s.id === activeSessionIdRef.current)) {
				setActiveSessionId(list[0].id);
			}
		} catch {
			// ponytail: silent — shim mode or missing project
		}
	}, []);

	useEffect(() => {
		void refreshLlm();
	}, [refreshLlm]);

	// ponytail: subscribe to streamed chat events so the reasoning trace (and
	// any future streaming text deltas) lands live instead of arriving all at
	// once when chatRun resolves. We only act on `thinking` here — text deltas
	// are ignored in the renderer today because the chat already renders the
	// final assistant text on chatRun resolve, and a parallel live stream
	// would race the final message. Add `text` handling when that flow lands.
	useEffect(() => {
		const unsubChatEvent = window.electronAPI.onAiEditionChatEvent((event: AiEditionChatEvent) => {
			if (event.sessionId !== thinkingRunSessionRef.current) return;
			if (event.kind === "thinking") {
				setThinkingText((prev) => prev + event.delta);
			} else if (event.kind === "toolStart") {
				setLiveTools((prev) => [...prev, { name: event.name, status: "running" }]);
			} else if (event.kind === "toolEnd") {
				setLiveTools((prev) => {
					const idx = [...prev]
						.reverse()
						.findIndex((item) => item.name === event.name && item.status === "running");
					if (idx === -1) {
						return [
							...prev,
							{ name: event.name, status: event.ok ? "done" : "error", summary: event.summary },
						];
					}
					const target = prev.length - 1 - idx;
					const next = [...prev];
					next[target] = {
						name: event.name,
						status: event.ok ? "done" : "error",
						summary: event.summary,
					};
					return next;
				});
			}
		});
		return unsubChatEvent;
	}, []);

	useEffect(() => {
		if (!projectId) {
			setSessions([]);
			setActiveSessionId(null);
			setMessages([]);
			return;
		}
		void refreshSessions(projectId, true);
	}, [projectId, refreshSessions]);

	useEffect(() => {
		if (!projectId || !activeSessionId) {
			setMessages([]);
			return;
		}
		void (async () => {
			try {
				const session = await nativeBridgeClient.aiEdition.chatSelectSession(
					projectId,
					activeSessionId,
				);
				if (session) {
					setMessages(
						session.messages.map((m) => ({
							id: m.id,
							role: m.role,
							content: m.content,
							time: m.createdAt,
							toolCalls: m.toolCalls,
							checkpointId: m.checkpointId ?? null,
						})),
					);
				} else {
					setMessages([]);
				}
			} catch {
				// ponytail: silent — shim mode
			}
		})();
	}, [projectId, activeSessionId]);

	useEffect(() => {
		scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
	});

	// Apply a document returned by the agent (tool batch or undo). setDocument
	// pushes the previous doc to the local undo stack (Cmd+Z also works), then
	// saveDocument persists it to disk.
	const applyAgentDocument = useCallback(async (doc: unknown) => {
		const parsed = ensureDocument(doc);
		const store = useProjectStore.getState();
		store.setDocument(parsed);
		await store.saveDocument(parsed);
	}, []);

	const send = async (overrideText?: string) => {
		const text = (overrideText ?? input).trim();
		if (!projectId || !text || busy) return;
		// ponytail: nothing to talk to. Bounce to the settings modal instead of
		// firing a doomed request. The composer is disabled in this state too,
		// but Auto-enhance calls send() directly and Enter can slip through.
		if (!canChat) {
			toast.error(t("chat.composerDisabledNoProvider"));
			setSettingsOpen(true);
			return;
		}
		setInput("");
		setBusy(true);
		// ponytail: prepare the live reasoning-trace accumulator. Late events
		// from a previous run (or from another panel/window) won't match this
		// sessionId and are dropped by the subscription above.
		setThinkingText("");
		setThinkingExpanded(false);
		setLiveTools([]);
		thinkingRunSessionRef.current = null;
		// ponytail: pre-seed the user message so the rewind ↩ button is
		// available before the server confirms. Mirrors axcut's
		// `before-message` checkpoint that runChat records in chat-service.
		const optimisticUserId = `local_${Date.now()}_u`;
		setMessages((prev) => [
			...prev,
			{
				id: optimisticUserId,
				role: "user",
				content: text,
				time: new Date().toLocaleTimeString(),
				checkpointId: optimisticUserId,
			},
		]);
		try {
			// Mirror axcut's `getOrCreateSession`: the composer works with zero
			// setup, so the first message on a project with no sessions yet
			// silently starts one instead of no-op'ing.
			let sessionId = activeSessionId;
			if (!sessionId) {
				const created = await nativeBridgeClient.aiEdition.chatCreateSession(projectId);
				sessionId = created.id;
				setSessions((prev) => [...prev, created]);
				setActiveSessionId(sessionId);
			}
			// ponytail: start collecting the live reasoning trace for THIS run —
			// the subscription only appends deltas whose sessionId matches.
			thinkingRunSessionRef.current = sessionId;
			// Send the current document snapshot so the agent can run edit tools
			// against it (P1). Falls back to text-only chat when no doc is open.
			const documentSnapshot = useProjectStore.getState().document ?? undefined;
			const result = await nativeBridgeClient.aiEdition.chatRun(
				projectId,
				sessionId,
				text,
				documentSnapshot,
			);
			const assistant = result.assistantMessage;
			if (result.success && assistant) {
				if (result.document) {
					try {
						await applyAgentDocument(result.document);
					} catch (err) {
						toast.error(t("chat.applyEditsFailed"), {
							description: err instanceof Error ? err.message : String(err),
						});
					}
				}
				setMessages((prev) => [
					...prev,
					{
						role: "assistant",
						content: assistant.content,
						time: new Date().toLocaleTimeString(),
						toolCalls: assistant.toolCalls,
						// ponytail: snapshot the live reasoning trace onto the
						// finished message so it can be revisited (collapsed by
						// default, click-to-expand) instead of vanishing. The
						// live accumulator is cleared in `finally`.
						thinking: thinkingText || undefined,
					},
				]);
				void refreshSessions(projectId);
			} else {
				toast.error(result.error ?? t("chat.chatFailed"));
			}
		} catch (err) {
			toast.error(t("chat.chatFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setBusy(false);
			// ponytail: stop accepting thinking deltas and drop the in-flight
			// preview — the snapshot was either attached to the assistant
			// message above, or there's no message to attach it to (failure).
			thinkingRunSessionRef.current = null;
			setThinkingText("");
			setThinkingExpanded(false);
			setLiveTools([]);
		}
	};

	// Auto-send a prompt handed over by another part of the UI (e.g. the
	// timeline's Auto-enhance → "Smart zooms + cuts with AI"). Routes through
	// the normal send() so sessions/checkpoints/rewind all keep working; the
	// message shows in the composer's history exactly as if typed.
	// The confirmation toast lives here because only this side knows the prompt
	// was taken — send() bounces it to the settings modal with no provider.
	// ponytail: one producer today, so the toast copy is assumed to be its own.
	// A second producer needs the bus to carry its confirmation string.
	const pendingPrompt = useChatPromptBus((s) => s.pending);
	const consumePrompt = useChatPromptBus((s) => s.consume);
	// biome-ignore lint/correctness/useExhaustiveDependencies: send() is intentionally not a dep (recreated each render); consume() clears `pending` so this fires once per queued prompt.
	useEffect(() => {
		if (!pendingPrompt || !projectId || busy) return;
		consumePrompt();
		if (canChat) toast.success(tTimeline("toolbar.aiEnhanceRequested"));
		void send(pendingPrompt);
	}, [pendingPrompt, projectId, busy, consumePrompt, canChat, tTimeline]);

	// ponytail: per-user-message rewind. Pops a confirmation popover, then
	// asks the main process to roll the session + document back to the
	// snapshot taken right before the user hit Send. axcut parity.
	const [rewindFor, setRewindFor] = useState<{
		messageId: string;
		anchor: { left: number; bottom: number } | null;
	} | null>(null);
	const confirmRewind = useCallback(
		async (messageId: string) => {
			if (!projectId || !activeSessionId) return;
			try {
				const result = await nativeBridgeClient.aiEdition.chatRewind(
					projectId,
					activeSessionId,
					messageId,
				);
				if (!result.success) {
					toast.error(result.error ?? t("chat.rewindFailed"));
					setRewindFor(null);
					return;
				}
				const doc = (result as { document?: unknown }).document;
				if (doc) await applyAgentDocument(doc);
				setMessages(
					result.messages.map((m) => ({
						id: m.id,
						role: m.role,
						content: m.content,
						time: m.createdAt,
						toolCalls: m.toolCalls,
						checkpointId: m.checkpointId ?? null,
					})),
				);
				setInput(result.prompt);
				toast.success(t("chat.rewoundSuccess"));
			} catch (err) {
				toast.error(t("chat.rewindFailed"), {
					description: err instanceof Error ? err.message : String(err),
				});
			} finally {
				setRewindFor(null);
			}
		},
		[projectId, activeSessionId, applyAgentDocument, t],
	);

	useEffect(() => {
		if (!rewindFor) return;
		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest("[data-rewind-confirmation], [data-rewind-trigger]")) {
				return;
			}
			setRewindFor(null);
		};
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setRewindFor(null);
		};
		globalThis.document.addEventListener("pointerdown", handlePointerDown);
		globalThis.document.addEventListener("keydown", handleKeyDown);
		return () => {
			globalThis.document.removeEventListener("pointerdown", handlePointerDown);
			globalThis.document.removeEventListener("keydown", handleKeyDown);
		};
	}, [rewindFor]);

	const activeProviderDef = llmConfig
		? PROVIDER_DEFINITIONS.find((d) => d.id === llmConfig.provider)
		: undefined;
	const modelLabel = llmConfig
		? llmConfig.model ||
			(activeProviderDef?.authKind === "local-cli"
				? activeProviderDef.label
				: t("chat.configureModel"))
		: t("chat.configureModel");
	const editsAllowed = llmConfig?.allowAgentEdits !== false;
	const toggleAllowEdits = useCallback(async () => {
		if (!llmConfig || editsToggleBusy) return;
		setEditsToggleBusy(true);
		const nextAllowed = llmConfig.allowAgentEdits === false;
		try {
			const result = await nativeBridgeClient.aiEdition.llmSetConfig({
				...llmConfig,
				allowAgentEdits: nextAllowed,
			});
			if (result.success) {
				setLlmConfig({ ...llmConfig, allowAgentEdits: nextAllowed });
			} else {
				toast.error(result.error ?? t("chat.editsToggleFailed"));
			}
		} catch (err) {
			toast.error(t("chat.editsToggleFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setEditsToggleBusy(false);
		}
	}, [llmConfig, editsToggleBusy, t]);
	const providerSupportsReasoning = Boolean(
		llmConfig &&
			PROVIDER_DEFINITIONS.find((d) => d.id === llmConfig.provider)?.supportsReasoningEffort,
	);
	const currentReasoningEffort: ReasoningEffort =
		(llmConfig?.reasoningEffort as ReasoningEffort | undefined) ?? "medium";
	const reasoningLabel =
		providerSupportsReasoning && llmConfig
			? getReasoningEffortLabel(llmConfig.provider, currentReasoningEffort)
			: null;

	const selectReasoningEffort = useCallback(
		async (effort: ReasoningEffort) => {
			if (!llmConfig) return;
			setReasoningBusy(true);
			try {
				const result = await nativeBridgeClient.aiEdition.llmSetConfig({
					...llmConfig,
					reasoningEffort: effort,
				});
				if (result.success) {
					setLlmConfig({ ...llmConfig, reasoningEffort: effort });
					setReasoningOpen(false);
				} else {
					toast.error(result.error ?? t("chat.reasoningEffortUpdateFailed"));
				}
			} catch (err) {
				toast.error(t("chat.reasoningEffortUpdateFailed"), {
					description: err instanceof Error ? err.message : String(err),
				});
			} finally {
				setReasoningBusy(false);
			}
		},
		[llmConfig, t],
	);

	const toggleReasoningOpen = useCallback(() => {
		setReasoningOpen((wasOpen) => {
			if (!wasOpen) {
				const rect = reasoningButtonRef.current?.getBoundingClientRect();
				if (rect) {
					setReasoningMenuRect({ left: rect.left, bottom: window.innerHeight - rect.top + 4 });
				}
			}
			return !wasOpen;
		});
	}, []);

	const toggleModelPopoverOpen = useCallback(() => {
		// Mirrors axcut's providerButtonRef handler: with no provider configured
		// yet there's nothing to quick-pick a model from, so go straight to the
		// full settings modal (the "providers" screen) instead of toggling a
		// popover that would render empty.
		if (!llmConfig) {
			setSettingsOpen(true);
			return;
		}
		setModelPopoverOpen((wasOpen) => {
			if (!wasOpen) {
				const rect = modelButtonRef.current?.getBoundingClientRect();
				if (rect) {
					// The popover opens upward from the pill and can hold a long,
					// scrollable model list — cap its height to the space actually
					// available above the button so it never overflows off the top
					// of the window (only "bottom" is set; nothing clamps "top").
					setModelPopoverRect({
						left: rect.left,
						bottom: window.innerHeight - rect.top + 4,
						maxHeight: Math.max(160, rect.top - 12),
					});
				}
			}
			return !wasOpen;
		});
	}, [llmConfig]);

	// Real context usage — feeds the badge in the chat strip and gates the
	// auto-compact heuristic on the main side. Recomputed on every messages
	// change so the % tracks the live history.
	const budget = computeBudget(messages);

	const [compactNowPending, setCompactNowPending] = useState(false);
	const compactNow = useCallback(async () => {
		if (!projectId || !activeSessionId || compactNowPending) return;
		setCompactNowPending(true);
		try {
			const result = await nativeBridgeClient.aiEdition.chatCompact(projectId, activeSessionId);
			if (!result) {
				toast.info(t("chat.notEnoughHistory"));
				return;
			}
			setMessages(
				result.session.messages.map((m) => ({
					id: m.id,
					role: m.role,
					content: m.content,
					time: m.createdAt,
					toolCalls: m.toolCalls,
					checkpointId: m.checkpointId ?? null,
				})),
			);
			toast.success(t("chat.compactedSuccess"));
		} catch (err) {
			toast.error(t("chat.compactFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setCompactNowPending(false);
		}
	}, [projectId, activeSessionId, compactNowPending, t]);

	const newChat = useCallback(async () => {
		if (!projectId) return;
		try {
			const created = await nativeBridgeClient.aiEdition.chatCreateSession(projectId);
			setSessions((prev) => [...prev, created]);
			setActiveSessionId(created.id);
			setMessages([]);
		} catch (err) {
			toast.error(t("chat.createSessionFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		}
	}, [projectId, t]);

	const selectSession = useCallback((id: string) => {
		setActiveSessionId(id);
	}, []);

	const handleDelete = useCallback(
		async (id: string) => {
			if (!projectId) return;
			try {
				const res = await nativeBridgeClient.aiEdition.chatDeleteSession(projectId, id);
				if (!res.success) return;
				setSessions((prev) => prev.filter((s) => s.id !== id));
				if (activeSessionId === id) {
					setActiveSessionId(null);
					setMessages([]);
				}
			} catch (err) {
				toast.error(t("chat.deleteSessionFailed"), {
					description: err instanceof Error ? err.message : String(err),
				});
			}
		},
		[projectId, activeSessionId, t],
	);

	const handleRename = useCallback(
		async (id: string, title: string) => {
			if (!projectId) return;
			const trimmed = title.trim();
			if (!trimmed) return;
			try {
				const updated = await nativeBridgeClient.aiEdition.chatRenameSession(
					projectId,
					id,
					trimmed,
				);
				if (updated) {
					setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
				}
			} catch (err) {
				toast.error(t("chat.renameSessionFailed"), {
					description: err instanceof Error ? err.message : String(err),
				});
			}
		},
		[projectId, t],
	);

	// ponytail: inline session rename. Click the title to edit, Enter saves,
	// Escape cancels, blur saves when the value is non-empty (axcut parity).
	const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
	const [editingTitle, setEditingTitle] = useState("");
	const editingInputRef = useRef<HTMLInputElement | null>(null);
	const beginEditTitle = useCallback((id: string, currentTitle: string) => {
		setEditingSessionId(id);
		setEditingTitle(currentTitle);
	}, []);
	const cancelEditTitle = useCallback(() => {
		setEditingSessionId(null);
		setEditingTitle("");
	}, []);
	const commitEditTitle = useCallback(
		async (id: string) => {
			const next = editingTitle.trim();
			if (!next) {
				cancelEditTitle();
				return;
			}
			setEditingSessionId(null);
			await handleRename(id, next);
		},
		[editingTitle, handleRename, cancelEditTitle],
	);

	const currentSession = sessions.find((s) => s.id === activeSessionId) ?? null;

	return (
		<aside className={styles.panel}>
			<div className={styles.panelHeader}>
				<div className={styles.chatTopBar}>
					<div className={styles.chatSessionGroup}>
						{activeSessionId && editingSessionId === activeSessionId ? (
							<input
								ref={editingInputRef}
								type="text"
								autoFocus
								className={styles.chatSessionInput}
								value={editingTitle}
								onChange={(event) => setEditingTitle(event.target.value)}
								onFocus={(event) => event.currentTarget.select()}
								onBlur={() => {
									if (editingSessionId) void commitEditTitle(editingSessionId);
								}}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										if (event.nativeEvent.isComposing || event.keyCode === 229) return;
										event.preventDefault();
										if (editingSessionId) void commitEditTitle(editingSessionId);
									} else if (event.key === "Escape") {
										event.preventDefault();
										cancelEditTitle();
									}
								}}
							/>
						) : (
							<button
								type="button"
								className={styles.chatSessionTrigger}
								onClick={() => setChatsOpen(true)}
								title={t("chat.history")}
							>
								<Clock size={12} aria-hidden="true" />
								<span className={styles.chatSessionTitle}>
									{currentSession?.title ?? t("chat.newConversation")}
								</span>
								<ChevronDown size={11} aria-hidden="true" />
							</button>
						)}
						{activeSessionId && editingSessionId !== activeSessionId ? (
							<div className={styles.chatSessionInlineBtns}>
								<button
									type="button"
									className={styles.chatIconBtn}
									title={t("chat.renameConversation")}
									aria-label={t("chat.renameConversation")}
									onClick={() => {
										if (currentSession) beginEditTitle(activeSessionId, currentSession.title);
									}}
								>
									<Pencil size={12} />
								</button>
								<button
									type="button"
									className={styles.chatIconBtn}
									title={t("chat.deleteConversation")}
									aria-label={t("chat.deleteConversation")}
									onClick={() => {
										if (!currentSession) return;
										if (
											window.confirm(
												t("chat.confirmDeleteConversation", { title: currentSession.title }),
											)
										) {
											void handleDelete(activeSessionId);
										}
									}}
								>
									<Trash2 size={12} />
								</button>
							</div>
						) : null}
					</div>

					<div className={styles.chatTopBarActions}>
						{messages.length > 0 ? (
							<span
								className={styles.ctxPill}
								title={t("chat.contextTooltip", {
									usedTokens: budget.usedTokens,
									budgetTokens: budget.budgetTokens,
								})}
							>
								<span className={styles.d} aria-hidden />
								{Math.min(100, Math.round(budget.ratio * 100))}%
							</span>
						) : null}
						{messages.length >= 4 ? (
							<button
								type="button"
								className={styles.chatIconBtn}
								title={t("chat.compactContext")}
								aria-label={t("chat.compactContext")}
								onClick={() => void compactNow()}
								disabled={!activeSessionId || compactNowPending}
							>
								<Minimize2 size={13} />
							</button>
						) : null}
						<button
							type="button"
							className={styles.chatIconBtn}
							title={t("chat.newConversation")}
							aria-label={t("chat.newConversation")}
							onClick={newChat}
						>
							<Plus size={14} />
						</button>
						<button
							type="button"
							className={styles.chatIconBtn}
							title={t("chat.aiSettings")}
							aria-label={t("chat.aiSettings")}
							onClick={() => setSettingsOpen(true)}
						>
							<Settings size={13} />
						</button>
					</div>
				</div>
			</div>

			<div className={`${styles.panelBody} ${styles.chatFeed}`} ref={scrollRef}>
				{!canChat && messages.length === 0 ? (
					<ChatWelcome onOpenProviderSettings={() => setSettingsOpen(true)} />
				) : messages.length === 0 ? (
					<ChatQuickActions
						providerLabel={
							activeProviderDef
								? llmConfig?.model
									? `${activeProviderDef.label} · ${llmConfig.model}`
									: activeProviderDef.label
								: modelLabel
						}
						disabled={busy}
						onSelectPrompt={(prompt) => void send(prompt)}
					/>
				) : (
					<>
						{messages.map((m, i) => {
							const isUser = m.role === "user";
							return (
								<div
									className={`${styles.msg} ${isUser ? styles.msgUser : styles.msgAssistant}`}
									key={m.id ?? i}
								>
									{!isUser ? (
										<div className={styles.msgHead}>
											<span className={styles.msgAuthorBadge}>
												<Sparkles size={10} aria-hidden="true" />
												{t("chat.authorAssistant")}
											</span>
											{m.time ? <span className={styles.msgTime}>{m.time}</span> : null}
										</div>
									) : null}

									{m.thinking && !isUser ? (
										<ThinkingBlock
											text={m.thinking}
											expanded={m.id !== undefined && thinkingExpandedIds.has(m.id)}
											onToggle={() => {
												if (!m.id) return;
												setThinkingExpandedIds((prev) => {
													const next = new Set(prev);
													if (next.has(m.id!)) {
														next.delete(m.id!);
													} else {
														next.add(m.id!);
													}
													return next;
												});
											}}
											label={t("chat.thinking")}
										/>
									) : null}

									{m.toolCalls?.length ? (
										<details className={styles.toolCard} open={m.toolCalls.length <= 3}>
											<summary className={styles.toolCardSummary}>
												<Wrench size={11} aria-hidden="true" />
												<span>{t("chat.toolCardCount", { count: m.toolCalls.length })}</span>
											</summary>
											<ul className={styles.toolCardList}>
												{m.toolCalls.map((call, j) => (
													<li key={`${call.name}-${j}`} className={styles.toolCardItem}>
														<Check size={11} className={styles.toolOkIcon} aria-hidden="true" />
														<span>{call.summary}</span>
													</li>
												))}
											</ul>
										</details>
									) : null}

									<div className={isUser ? styles.msgBubbleUser : styles.msgBubbleAssistant}>
										{isUser ? m.content : <ChatMarkdown content={m.content} />}
									</div>

									<div className={styles.msgFooterActions}>
										{isUser && m.checkpointId ? (
											<button
												type="button"
												data-rewind-trigger="true"
												className={styles.msgActionBtn}
												title={t("chat.rewindToMessage")}
												aria-label={t("chat.rewindToMessage")}
												aria-expanded={rewindFor?.messageId === m.id}
												onClick={(event) => {
													const rect = event.currentTarget.getBoundingClientRect();
													setRewindFor({
														messageId: m.id ?? "",
														anchor: {
															left: rect.left + rect.width / 2,
															bottom: window.innerHeight - rect.top + 6,
														},
													});
												}}
											>
												<RotateCcw size={11} />
											</button>
										) : null}
										<button
											type="button"
											className={styles.msgActionBtn}
											title={t("chat.copyMessage")}
											aria-label={t("chat.copyMessage")}
											onClick={() => {
												void navigator.clipboard.writeText(m.content).then(
													() => toast.success(t("chat.copiedToClipboard")),
													() => toast.error(t("chat.copyFailed")),
												);
											}}
										>
											<Copy size={11} />
										</button>
									</div>
								</div>
							);
						})}

						{busy ? (
							<div className={`${styles.msg} ${styles.msgAssistant}`} aria-live="polite">
								<div className={styles.msgHead}>
									<span className={styles.msgAuthorBadge}>
										<Loader2 size={10} className="animate-spin" aria-hidden="true" />
										{t("chat.authorAssistant")}
									</span>
								</div>

								{liveTools.length > 0 ? (
									<div className={styles.toolCard}>
										<div className={styles.toolCardSummary}>
											<Wrench size={11} aria-hidden="true" />
											<span>{t("chat.toolCardRunning")}</span>
										</div>
										<ul className={styles.toolCardList}>
											{liveTools.map((tool, idx) => (
												<li key={`${tool.name}-${idx}`} className={styles.toolCardItem}>
													{tool.status === "running" ? (
														<Loader2 size={11} className="animate-spin" aria-hidden="true" />
													) : tool.status === "done" ? (
														<Check size={11} className={styles.toolOkIcon} aria-hidden="true" />
													) : (
														<AlertCircle
															size={11}
															className={styles.toolErrIcon}
															aria-hidden="true"
														/>
													)}
													<span>{tool.summary || tool.name}</span>
												</li>
											))}
										</ul>
									</div>
								) : null}

								{thinkingText ? (
									<ThinkingBlock
										text={thinkingText}
										expanded={thinkingExpanded}
										onToggle={() => setThinkingExpanded((v) => !v)}
										label={t("chat.thinking")}
									/>
								) : liveTools.length === 0 ? (
									<div className={styles.msgThinkingPlaceholder}>
										<Loader2 size={12} className="animate-spin" aria-hidden="true" />
										<span>{t("chat.thinking")}</span>
									</div>
								) : null}
							</div>
						) : null}
					</>
				)}
			</div>

			<div className={styles.chatInput}>
				<div className={styles.composerCard}>
					<textarea
						className={styles.composerTextarea}
						placeholder={
							canChat ? t("chat.composerPlaceholder") : t("chat.composerDisabledNoProvider")
						}
						value={input}
						disabled={!canChat}
						rows={1}
						onChange={(e) => setInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey) {
								// IME-safe Enter submit: never fire while confirming CJK composition.
								if (e.nativeEvent.isComposing || e.keyCode === 229) return;
								e.preventDefault();
								void send();
							}
						}}
					/>
					<div className={styles.composerBar}>
						<div className={styles.composerControls}>
							<button
								ref={modelButtonRef}
								type="button"
								className={styles.modelPicker}
								aria-label={t("chat.modelLabel")}
								aria-haspopup="menu"
								aria-expanded={modelPopoverOpen}
								onClick={toggleModelPopoverOpen}
							>
								<span
									className={`${styles.composerDot} ${canChat ? styles.composerDotReady : ""}`}
									aria-hidden="true"
								/>
								<span className={styles.modelPickerLabel}>{modelLabel}</span>
								<ChevronDown size={11} aria-hidden="true" />
							</button>

							{reasoningLabel ? (
								<button
									ref={reasoningButtonRef}
									type="button"
									className={styles.composerPill}
									aria-label={t("chat.reasoningEffortLabel")}
									aria-haspopup="menu"
									aria-expanded={reasoningOpen}
									onClick={toggleReasoningOpen}
								>
									{reasoningLabel}
								</button>
							) : null}

							{llmConfig && canChat ? (
								<button
									type="button"
									className={`${styles.composerPill} ${editsAllowed ? styles.composerPillOn : styles.composerPillWarn}`}
									title={editsAllowed ? t("chat.editsModeAutoHint") : t("chat.editsModeAskHint")}
									disabled={editsToggleBusy}
									onClick={() => void toggleAllowEdits()}
								>
									<ShieldCheck size={11} aria-hidden="true" />
									<span>{editsAllowed ? t("chat.editsModeAuto") : t("chat.editsModeAsk")}</span>
								</button>
							) : null}
						</div>

						<button
							type="button"
							className={styles.sendBtn}
							title={canChat ? t("chat.sendTitle") : t("chat.composerDisabledNoProvider")}
							aria-label={t("chat.send")}
							onClick={() => void send()}
							disabled={busy || !input.trim() || !canChat}
						>
							{busy ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={14} />}
						</button>
					</div>
				</div>

				{reasoningOpen && reasoningMenuRect
					? createPortal(
							<div
								role="menu"
								style={{
									position: "fixed",
									left: reasoningMenuRect.left,
									bottom: reasoningMenuRect.bottom,
									minWidth: 160,
									background: "var(--surface)",
									border: "1px solid var(--border)",
									borderRadius: "var(--r-md)",
									boxShadow: "var(--elev-pop)",
									padding: 4,
									zIndex: 1000,
								}}
							>
								{getReasoningEffortOptions(llmConfig?.provider ?? "").map((option) => (
									<button
										type="button"
										key={option}
										role="menuitem"
										disabled={reasoningBusy}
										onClick={() => void selectReasoningEffort(option)}
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											gap: 8,
											width: "100%",
											padding: "6px 10px",
											border: "none",
											background:
												option === currentReasoningEffort ? "var(--surface-3)" : "transparent",
											color: "var(--fg)",
											borderRadius: "var(--r-sm)",
											cursor: "pointer",
											fontSize: 12.5,
										}}
									>
										{getReasoningEffortLabel(llmConfig?.provider ?? "", option)}
										{option === currentReasoningEffort ? <Check size={12} /> : null}
									</button>
								))}
							</div>,
							document.body,
						)
					: null}

				{modelPopoverOpen && modelPopoverRect && llmConfig ? (
					<ModelQuickPopover
						anchorRect={modelPopoverRect}
						llmConfig={llmConfig}
						connectedProviders={connectedProviders ?? []}
						onClose={() => setModelPopoverOpen(false)}
						onConfigChange={() => void refreshLlm()}
						onOpenFullSettings={() => setSettingsOpen(true)}
					/>
				) : null}
			</div>
			<ProviderSettings
				open={settingsOpen}
				onClose={() => {
					setSettingsOpen(false);
					void refreshLlm();
				}}
			/>
			<ChatHistoryModal
				open={chatsOpen}
				onClose={() => setChatsOpen(false)}
				sessions={sessions}
				activeSessionId={activeSessionId}
				onSelect={selectSession}
				onNew={newChat}
			/>
			{rewindFor && rewindFor.anchor
				? createPortal(
						<div
							data-rewind-confirmation="true"
							role="dialog"
							aria-label={t("chat.rewindConfirmTitle")}
							style={{
								position: "fixed",
								left: rewindFor.anchor.left - 130,
								bottom: rewindFor.anchor.bottom,
								width: 260,
								background: "var(--surface)",
								border: "1px solid var(--border)",
								borderRadius: "var(--r-md)",
								boxShadow: "var(--elev-pop)",
								padding: 12,
								zIndex: 1000,
							}}
						>
							<strong style={{ display: "block", marginBottom: 4 }}>
								{t("chat.rewindConfirmTitle")}
							</strong>
							<p
								style={{
									font: "400 12px/1.4 var(--font-body)",
									color: "var(--muted)",
									margin: "0 0 8px",
								}}
							>
								{t("chat.rewindConfirmBody")}
							</p>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
								<button
									type="button"
									onClick={() => setRewindFor(null)}
									style={{
										padding: "4px 10px",
										background: "transparent",
										border: "1px solid var(--border-soft)",
										borderRadius: "var(--r-sm)",
										color: "var(--fg-2)",
										font: "500 12px var(--font-body)",
										cursor: "pointer",
									}}
								>
									{tc("actions.cancel")}
								</button>
								<button
									type="button"
									onClick={() => void confirmRewind(rewindFor.messageId)}
									style={{
										padding: "4px 10px",
										background: "var(--accent)",
										border: "1px solid var(--accent)",
										borderRadius: "var(--r-sm)",
										color: "var(--bg)",
										font: "500 12px var(--font-body)",
										cursor: "pointer",
									}}
								>
									{t("chat.rewindConfirm")}
								</button>
							</div>
						</div>,
						document.body,
					)
				: null}
		</aside>
	);
}

const RAIL_BUTTONS: Array<{ id: LeftTab; labelKey: string; icon: React.ElementType }> = [
	{ id: "chat", labelKey: "leftRail.chat", icon: MessageSquare },
	{ id: "media", labelKey: "leftRail.media", icon: Film },
];

export function LeftRail({
	active,
	onChange,
}: {
	active: LeftTab;
	onChange: (id: LeftTab) => void;
}) {
	const t = useScopedT("editor");
	return (
		<aside className={`${styles.rail} ${styles.leftRail}`} aria-label={t("leftRail.ariaLabel")}>
			{RAIL_BUTTONS.map(({ id, labelKey, icon: Icon }) => (
				<button
					type="button"
					key={id}
					title={t(labelKey)}
					aria-label={t(labelKey)}
					aria-pressed={active === id}
					onClick={() => onChange(id)}
				>
					<Icon size={18} />
				</button>
			))}
		</aside>
	);
}
