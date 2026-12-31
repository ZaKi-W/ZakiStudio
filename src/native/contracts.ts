import type { MatteEngineId } from "../lib/ai-edition/portrait/config";
import type { SmartMarker } from "../lib/ai-edition/schema";
import type { SmartMarkerInput } from "../lib/ai-edition/timeline/smart-markers";

export const NATIVE_BRIDGE_CHANNEL = "native-bridge:invoke";
export const NATIVE_BRIDGE_VERSION = 1;

export type { MatteEngineId };

export type NativePlatform = "darwin" | "win32" | "linux";
export type CursorProviderKind = "native" | "none";
export type NativeCursorType =
	| "arrow"
	| "text"
	| "pointer"
	| "crosshair"
	| "open-hand"
	| "closed-hand"
	| "resize-ew"
	| "resize-ns"
	| "resize-nesw"
	| "resize-nwse"
	| "move"
	| "not-allowed"
	| "wait"
	| "app-starting"
	| "help"
	| "up-arrow";

export interface CursorTelemetryPoint {
	timeMs: number;
	cx: number;
	cy: number;
}

export interface CursorRecordingSample extends CursorTelemetryPoint {
	assetId?: string | null;
	visible?: boolean;
	cursorType?: NativeCursorType | null;
	interactionType?: "move" | "click" | "mouseup";
}

export interface NativeCursorAsset {
	id: string;
	platform: NativePlatform;
	imageDataUrl: string;
	width: number;
	height: number;
	hotspotX: number;
	hotspotY: number;
	scaleFactor?: number;
	cursorType?: NativeCursorType | null;
}

export interface CursorRecordingData {
	version: number;
	provider: CursorProviderKind;
	samples: CursorRecordingSample[];
	assets: NativeCursorAsset[];
}

export interface CursorCapabilities {
	telemetry: boolean;
	systemAssets: boolean;
	provider: CursorProviderKind;
}

export interface SystemCapabilities {
	bridgeVersion: typeof NATIVE_BRIDGE_VERSION;
	platform: NativePlatform;
	cursor: CursorCapabilities;
	project: {
		currentContext: boolean;
	};
}

export interface ProjectContext {
	currentProjectPath: string | null;
	currentVideoPath: string | null;
}

export interface ProjectPathResult {
	success: boolean;
	path?: string;
	message?: string;
	canceled?: boolean;
	error?: string;
}

export interface ProjectFileResult {
	success: boolean;
	path?: string;
	project?: unknown;
	message?: string;
	canceled?: boolean;
	error?: string;
}

// ---- Compositor view domain (Option A embed) -----------------------------
// Drives a native D3D11 compositor preview window embedded in the main app
// window. The Rust napi-rs addon (`compositor_view.node`) lives at
// `electron/native/compositor-view/` and is built OUT OF SCOPE for the TS
// layer; the service falls back to a safe no-op when the addon is absent so
// the renderer keeps running. Defined here (not in the addon .d.ts) so the
// renderer, the IPC contract, and the main-side service all import from a
// single TS source — never from the native `.d.ts`.

export interface CompositorViewRect {
	/** Device pixels, relative to the parent window's client area. */
	x: number;
	y: number;
	width: number;
	height: number;
}

export type CompositorParamValue = boolean | number | string;

export interface CompositorViewResult {
	id: number;
}

/** Which backend the native compositor runs on.
 *
 *  `"cpu"` = WARP rasterisation with software decode and encode, selected automatically
 *  when no usable D3D11 GPU is present. Output is identical to the GPU path — the effects
 *  all render — but the preview runs at roughly 8 fps with everything on and exports take
 *  minutes rather than seconds, so it is worth telling the user about.
 *
 *  `"none"` = no native compositor at all (addon absent: pure-web dev, jsdom). NOT a
 *  degraded-GPU signal — never warn on it. */
export type CompositorBackend = "hardware" | "cpu" | "none";

export interface CompositorBackendResult {
	backend: CompositorBackend;
}

/** A self-describing preview frame returned by `readFrame` (native → renderer): pixels
 *  (`data`, RGBA8, `width * height * 4` bytes) plus their dimensions and a monotonic
 *  generation. The hook keeps `gen` and passes it back as `sinceGen`; an unchanged frame
 *  is never re-delivered, so the whole per-frame copy cost vanishes while nothing moves. */
export interface CompositorFramePacket {
	gen: number;
	width: number;
	height: number;
	data: Buffer;
}

/** Un clip de la timeline pour l'export multiclip natif (fichiers screen+webcam + trim). */
export interface CompositorClipInput {
	screenPath: string;
	webcamPath: string;
	/** Optional grey-scale alpha matte video aligned with `webcamPath` (portrait cutout/blur/virtual). */
	mattePath?: string;
	sourceStartSec: number;
	sourceEndSec: number;
	/** temps source webcam = temps source screen − ceci. */
	webcamOffsetSec: number;
	/** `true` when this clip's screen asset has a decodable audio track the native
	 *  compositor should mix into the export. `false` skips audio decode/encode/mux
	 *  for this clip entirely (and the webcam path never carries audio by product
	 *  convention). Populated by `buildSceneDescription` and `buildNativeClipList`;
	 *  see the comment on the producer side for the exact rule. */
	hasAudio: boolean;
}

/** Bilan d'un export natif (mesure enveloppante §10 : frames, durée, fps). */
export interface CompositorExportResult {
	frames: number;
	wallS: number;
	fps: number;
	/** Durée de la vidéo exportée (secondes) — distincte de `wallS` (temps de rendu réel). */
	videoDurationS: number;
}

/** Taille/cadence/codec de sortie voulus. Tout omis → 1920x1080 / fps du 1er clip / h264. */
export interface CompositorExportParams {
	width?: number;
	height?: number;
	fps?: number;
	/** Target video bitrate in bits per second. */
	bitrate?: number;
	/** "h264" | "h265" — pas de vp9 (aucun équivalent matériel AMF côté natif). */
	codec?: string;
}

/** Sortie GIF native (le seul chemin GIF de l'app).
 *  Tout omis → 854×480, 12 fps, boucle infinie, pas de dithering —
 *  défauts choisis pour un GIF 8-bit-indexed lisible : 12 fps est la
 *  cadence historique de `gif.js` côté renderer, 854×480 tient
 *  confortablement dans la palette 256-couleurs sans banding visible
 *  sur du contenu de présentation. Le dithering Floyd-Steinberg est off
 *  par défaut (qualité acceptable sans, et double تقريبًا le coût CPU
 *  du quantize par frame). */
export interface CompositorExportGifParams {
	width?: number;
	height?: number;
	fps?: number;
	/** Compteur de loop GIF : `0` ou omis = infini, sinon `n` boucles finies. */
	loopCount?: number;
	/** Floyd-Steinberg error diffusion avant quantification. `false` par défaut. */
	dither?: boolean;
}

/** Bilan d'un export GIF natif. Mêmes champs que `CompositorExportResult`
 *  plus la taille du fichier sur disque (le format est petit, la
 *  taille est une mesure d'utilité). */
export interface CompositorExportGifResult {
	frames: number;
	wallS: number;
	fps: number;
	/** Durée du GIF exporté (s) — distincte de `wallS` (temps de rendu réel). */
	videoDurationS: number;
	/** Taille du fichier `.gif` final sur disque (octets), mesurée après
	 *  le drop de l'encodeur (donc après le flush du trailer GIF89a). */
	fileBytes: number;
}

// ---- Matte domain (portrait matting) ---------------------------------------
// Generates the grey-scale alpha video for a camera file. The renderer never runs
// inference itself: it asks for a matte, watches progress, and cancels. Every path
// the service hands back is one it derived itself from a validated cache key — see
// `electron/matte/paths.ts`.

/** What the host can do, and why not when it cannot. */
export interface MatteCapabilities {
	/** Engine this host would run, or null when none is available at all. */
	engine: MatteEngineId | null;
	available: boolean;
	/** Shown verbatim in the UI when `available` is false. */
	reason?: string;
	/**
	 * False while a model still has to be downloaded (Windows RVM). macOS has no
	 * download step, so it is always true there.
	 */
	modelReady: boolean;
}

/** Cache lookup only — never starts a generation. */
export interface MatteProbeResult {
	/**
	 * Key this source would use, or null when this host has no engine and therefore
	 * cannot derive one. Returned whether or not a matte exists, so the UI can show
	 * "already generated" without a round trip per render.
	 */
	matteKey: string | null;
	/** Absolute path of a usable cached matte, or null. */
	mattePath: string | null;
	cached: boolean;
}

export interface MatteGenerateResult {
	/** Null when the cache already held a valid matte and no job was started. */
	jobId: string | null;
	matteKey: string;
	mattePath: string | null;
	cached: boolean;
	/** Engine that produced (or will produce) the matte. */
	engine: MatteEngineId;
}

export interface MatteCancelResult {
	/** False when the job had already finished or was never known. */
	cancelled: boolean;
}

export interface MatteModelStatus {
	ready: boolean;
	downloadedBytes?: number;
	totalBytes?: number;
}

export type MatteProgressPhase = "preparing" | "processing" | "finalizing";

/** Streamed while a job runs; one event per progress tick from the helper. */
export interface MatteProgressEvent {
	jobId: string;
	phase: MatteProgressPhase;
	processedFrames: number;
	totalFrames: number;
	/** 0..100, derived from frames unless the helper reports a finer value. */
	percent: number;
}

// ---- AI Edition domain (Phase 1+) -----------------------------------------
// v3/v4 AxcutDocument projects live under userData/projects/<id>.openscreen
// (older builds used <id>.axcut, migrated on access). Project ids are
// uuid-prefixed strings (e.g. "proj_<uuid>"). Asset ids likewise.

export interface AiEditionProjectSummary {
	id: string;
	title: string;
	updatedAt: string;
	assetCount: number;
}

export interface AiEditionAssetResult {
	assetId: string;
	document: unknown;
}

export interface AiEditionDocumentResult {
	success: boolean;
	document?: unknown;
	error?: string;
}

export interface AiEditionLlmConfig {
	provider: string;
	model: string;
	/** Optional faster/lighter model used for automatic subtitle proofreading. */
	proofreadModel?: string;
	baseUrl?: string;
	/** Optional user-specified executable path for `local-cli` providers (e.g. `codex-cli`). */
	executablePath?: string;
	reasoningEffort?: string;
	/** P2.5 — when false, the agent must ask before running write tools.
	 * Undefined means enabled (edits allowed, protected by checkpoints). */
	allowAgentEdits?: boolean;
}

export type AiEditionLlmCredentialKind =
	| "api-key"
	| "codex"
	| "antigravity"
	| "github-device"
	| "github-pat";

export interface AiEditionLlmSnapshot {
	providerConfigs?: Record<string, AiEditionLlmConfig>;
	config: AiEditionLlmConfig | null;
	connectedProviders: string[];
	availableProviders: Array<{ id: string; label: string; authKind: string }>;
	/** Per-provider credential metadata so the UI can show `Connect via OAuth` vs `Connect via API key`. */
	credentialSummary: Array<{
		providerId: string;
		connected: boolean;
		authKind: string;
		credentialKind: AiEditionLlmCredentialKind | null;
		/** Optional human-readable status (e.g. ChatGPT plan/email or missing CLI hint). */
		detail?: string;
		/** Auto-detected or configured executable path for `local-cli` providers. */
		executablePath?: string | null;
	}>;
}

export interface AiEditionLlmDisconnectResult {
	success: boolean;
	snapshot: AiEditionLlmSnapshot;
}

export interface AiEditionLlmProviderModelsResult {
	models: string[];
	error?: string;
}

/** One executed agent tool call, rendered as a compact "applied: …" line in
 * the chat panel (P1.7). */
export interface AiEditionToolCallSummary {
	name: string;
	summary: string;
}

export interface AiEditionChatMessage {
	id: string;
	role: "user" | "assistant";
	content: string;
	createdAt: string;
	toolCalls?: AiEditionToolCallSummary[];
	/**
	 * id of the rewind-able document snapshot taken right before
	 * the user message triggered its chat turn. Non-null = the per-message
	 * ↩ button is shown. Matches axcut's Message.checkpointId.
	 */
	checkpointId?: string | null;
}

export interface AiEditionChatResult {
	success: boolean;
	assistantMessage?: AiEditionChatMessage;
	/** Updated document when the agent ran write tools during this turn. */
	document?: unknown;
	toolCalls?: AiEditionToolCallSummary[];
	error?: string;
	/** Document checkpoint id recorded for the user message that triggered this turn (axcut parity). */
	userMessageCheckpointId?: string;
}

export interface AiEditionChatRewindResult {
	success: true;
	document: unknown;
	messages: AiEditionChatMessage[];
	/** The user message content of the rewound turn, prefilled back into the composer. */
	prompt: string;
}

export interface AiEditionChatSessionSummary {
	id: string;
	projectId: string;
	title: string;
	createdAt: string;
	messageCount: number;
}

export interface AiEditionChatSession {
	id: string;
	projectId: string;
	title: string;
	createdAt: string;
	messages: AiEditionChatMessage[];
}

export interface AiEditionChatBudget {
	usedTokens: number;
	budgetTokens: number;
	ratio: number;
	/** Ratio * 100, clamped to 0..100 — what the "% context" pill shows. */
	fillPercent: number;
}

export interface AiEditionChatCompactResult {
	session: AiEditionChatSession;
	summaryMessageId: string | null;
	summary: string;
}

/**
 * Result of a caption translation run. `segments` maps TRANSCRIPT SEGMENT ID →
 * translated text; it is written into the document's caption translation layer,
 * never back onto the transcript. Partial maps are valid — a run that fails
 * halfway still returns what it managed to translate.
 */
export interface AiEditionCaptionTranslateResult {
	success: boolean;
	segments: Record<string, string>;
	/** Model that produced the translation, for provenance in the UI. */
	model?: string;
	error?: string;
}

export interface SmartMarkerRequest {
	inputs: SmartMarkerInput[];
}

export interface SmartMarkerResult {
	markers: SmartMarker[];
}

export interface AiEditionCaptionProofreadResult {
	success: boolean;
	/** segmentId -> corrected text (only entries that changed). */
	segments: Record<string, string>;
	/** Model that produced the proofreading pass. */
	model?: string;
	error?: string;
}

export type NativeBridgeErrorCode =
	| "INVALID_REQUEST"
	| "UNSUPPORTED_ACTION"
	| "NOT_FOUND"
	| "UNAVAILABLE"
	| "INTERNAL_ERROR";

export interface NativeBridgeError {
	code: NativeBridgeErrorCode;
	message: string;
	retryable: boolean;
}

export interface NativeBridgeMeta {
	version: typeof NATIVE_BRIDGE_VERSION;
	requestId: string;
	timestampMs: number;
}

export interface NativeBridgeSuccess<TData> {
	ok: true;
	data: TData;
	meta: NativeBridgeMeta;
}

export interface NativeBridgeFailure {
	ok: false;
	error: NativeBridgeError;
	meta: NativeBridgeMeta;
}

export type NativeBridgeResponse<TData = unknown> =
	| NativeBridgeSuccess<TData>
	| NativeBridgeFailure;

type EmptyPayload = Record<string, never>;

export type NativeBridgeRequest =
	| {
			domain: "system";
			action: "getPlatform";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "system";
			action: "getAssetBasePath";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "system";
			action: "getCapabilities";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "getCurrentContext";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "saveProjectFile";
			payload: {
				projectData: unknown;
				suggestedName?: string;
				existingProjectPath?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "loadProjectFile";
			payload?: {
				/** Folder to pre-fill the open dialog with, usually the user's
				 * last-opened project folder from userPreferences. */
				projectFolder?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "loadCurrentProjectFile";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "loadProjectFileFromPath";
			payload: { path: string };
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "setCurrentVideoPath";
			payload: {
				path: string;
			};
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "getCurrentVideoPath";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "project";
			action: "clearCurrentVideoPath";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "cursor";
			action: "getCapabilities";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "cursor";
			action: "getTelemetry";
			payload?: {
				videoPath?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "cursor";
			action: "getRecordingData";
			payload?: {
				videoPath?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.listProjects";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.get";
			payload: { projectId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.create";
			payload: { title?: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.save";
			payload: { document: unknown };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.delete";
			payload: { projectId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.addAsset";
			payload: { projectId: string; path: string; label?: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "document.removeAsset";
			payload: { projectId: string; assetId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "llm.getSnapshot";
			payload?: { probeCodexPath: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "llm.setConfig";
			payload: { config: AiEditionLlmConfig };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "llm.setApiKey";
			payload: { providerId: string; apiKey: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "llm.removeApiKey";
			payload: { providerId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "llm.disconnect";
			payload: { providerId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "llm.listProviderModels";
			payload: { providerId: string; executablePath?: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.run";
			payload: {
				projectId: string;
				sessionId: string;
				message: string;
				/** Current AxcutDocument snapshot — enables the agent tool loop.
				 * When omitted the chat runs text-only (no tools). */
				document?: unknown;
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.undoLastBatch";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.listSessions";
			payload: { projectId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.createSession";
			payload: { projectId: string; title?: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.selectSession";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.renameSession";
			payload: { projectId: string; sessionId: string; title: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.deleteSession";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.budget";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.compact";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.rewind";
			payload: { projectId: string; sessionId: string; messageId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.contextUsage";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.getState";
			payload: { projectId: string; document: unknown };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.prepareBaseCut";
			payload: { projectId: string; document: unknown; force?: boolean };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.run";
			payload: {
				projectId: string;
				document: unknown;
				prompt: string;
				engine: AiEditionVfxEngineId;
				model?: string;
				reasoningEffort?: string;
				newConversation?: boolean;
				freeformMode?: boolean;
				adaptExisting?: boolean;
				instruction?: string;
				displayMessage?: string;
				annotations?: AiEditionVfxFrameAnnotation[];
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.cancel";
			payload: { projectId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.selectVersion";
			payload: { projectId: string; document: unknown; versionId: string | null };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.deleteVersion";
			payload: { projectId: string; document: unknown; versionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.resetSession";
			payload: { projectId: string; document: unknown };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.selectSession";
			payload: { projectId: string; document: unknown; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.deleteSession";
			payload: { projectId: string; document: unknown; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.exportVersion";
			payload: {
				projectId: string;
				versionId: string | null;
				defaultFileName?: string;
				fpsPolicy?: "source" | "30" | "60";
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.cancelExport";
			payload: { projectId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.openWorkspace";
			payload: { projectId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.distillStyle";
			payload: {
				presetName: string;
				existingPrompt: string;
				feedbackMessages: string[];
				engine: AiEditionVfxEngineId;
				model?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "vfx.extractCommonRules";
			payload: {
				existingGlobalPrompt: string;
				presets: Array<{ id: string; name: string; prompt: string }>;
				engine: AiEditionVfxEngineId;
				model?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "chat.compactNow";
			payload: { projectId: string; sessionId: string };
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "captions.translate";
			/** `segments` are TRANSCRIPT segments, sent by id so the reply can be
			 *  re-keyed exactly. Stateless: no projectId, and nothing is written to
			 *  the document on the main side. */
			payload: {
				segments: Array<{ id: string; text: string }>;
				targetLanguage: string;
				sourceLanguage?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "timeline.analyzeSmartMarkers";
			payload: SmartMarkerRequest;
			requestId?: string;
	  }
	| {
			domain: "aiEdition";
			action: "captions.proofread";
			payload: {
				segments: Array<{ id: string; text: string }>;
				language?: string;
				vocabulary?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "createView";
			/** F3: optional real-recording sources (screen + webcam, two separate H264 files) +
			 *  cursor telemetry; omitted → the POC fixture. The compositor renders OFFSCREEN
			 *  at `rect.width`x`rect.height`; no HWND/native-window-handle is carried over IPC
			 *  anymore (the addon no longer parents a top-level window). `rect.x` / `rect.y`
			 *  are vestigial — kept on the wire so the existing `CompositorViewRect` shape
			 *  stays source-compatible. */
			payload: {
				rect: CompositorViewRect;
				screenPath?: string;
				webcamPath?: string;
				cursorPath?: string;
			};
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "probeBackend";
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "setRect";
			payload: { id: number; rect: CompositorViewRect };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "readFrame";
			/** Polled every rAF tick (target ~30fps) by the renderer's
			 *  `useNativeCompositorView` hook. `sinceGen` is the generation the hook
			 *  last painted; native returns a {@link CompositorFramePacket} only when a
			 *  newer frame exists, else `null` (view absent, no frame yet, or the hook
			 *  already holds the current generation — the idle path, no buffer copied).
			 *  The nested `data` Buffer survives IPC via Electron's structured clone. */
			payload: { id: number; sinceGen: number };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "setParam";
			payload: { id: number; key: string; value: CompositorParamValue };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "setPlaying";
			payload: { id: number; playing: boolean };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "destroyView";
			payload: { id: number };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "exportMulti";
			payload: {
				clips: CompositorClipInput[];
				outPath?: string;
				sceneJson?: string;
				params?: CompositorExportParams;
			};
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "presentTime";
			payload: { id: number; seconds: number };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "setScene";
			payload: { id: number; sceneJson: string };
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "setActiveClip";
			payload: {
				id: number;
				screenPath: string;
				webcamPath: string;
				webcamOffsetSec: number;
				/** Index in the sorted SceneDescription.clips stream (disambiguates shared assets). */
				clipIndex: number;
				/** Current screen-source time within the active clip's source window. */
				sourceTimeSec: number;
			};
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "exportGif";
			/** Même payload que `exportMulti` : GIF et MP4 sont le même rendu
			 *  (`walk_composited_timeline` côté Rust) et ne diffèrent que par
			 *  l'encodeur. La scène porte fond / layout / webcam / curseur, donc
			 *  il n'y a aucune entrée spécifique au GIF. */
			payload: {
				clips: CompositorClipInput[];
				outPath?: string;
				sceneJson?: string;
				params?: CompositorExportGifParams;
			};
			requestId?: string;
	  }
	| {
			domain: "compositor";
			action: "cancelExport";
			payload?: Record<string, never>;
			requestId?: string;
	  }
	| {
			domain: "matte";
			action: "capabilities";
			payload?: EmptyPayload;
			requestId?: string;
	  }
	| {
			domain: "matte";
			action: "probe";
			/** Pure cache lookup. Cheap enough to call when a pane opens. */
			payload: { sourcePath: string };
			requestId?: string;
	  }
	| {
			domain: "matte";
			action: "generate";
			payload: {
				sourcePath: string;
				/** Target long edge; omitted → the service default. Part of the cache key. */
				longEdgePx?: number;
			};
			requestId?: string;
	  }
	| {
			domain: "matte";
			action: "cancel";
			payload: { jobId: string };
			requestId?: string;
	  }
	| {
			domain: "matte";
			action: "ensureModel";
			payload?: EmptyPayload;
			requestId?: string;
	  };

export type NativeBridgeEventName =
	| "project.contextChanged"
	| "cursor.providerChanged"
	| "cursor.telemetryLoaded"
	| "ai-edition.chat-event"
	| "matte.progress";

// streamed chat-progress event broadcast by runChat so the renderer
// can render text deltas + tool ops live instead of waiting for the final RPC
// return. Empty `assistant` slot + `kind: "error"` means the upstream
// provider failed and the toast was a side-channel; the renderer shows it
// inline so the chat doesn't appear to "echo back my question".
export type AiEditionChatEvent =
	| { kind: "text"; sessionId: string; delta: string }
	| { kind: "thinking"; sessionId: string; delta: string }
	| { kind: "toolStart"; sessionId: string; name: string; args: unknown }
	| { kind: "toolEnd"; sessionId: string; name: string; ok: boolean; summary?: string }
	| { kind: "error"; sessionId: string; message: string };

export type AiEditionVfxEngineId = "antigravity-cli" | "codex-cli";

export interface AiEditionVfxToolLogEntry {
	name: string;
	ok: boolean;
	summary?: string;
}

export interface AiEditionVfxChatMessage {
	instruction?: string;
	id: string;
	role: "user" | "assistant";
	content: string;
	createdAt: string;
	engine?: AiEditionVfxEngineId;
	model?: string;
	thinking?: string;
	toolCalls?: AiEditionVfxToolLogEntry[];
	versionId?: string;
	durationMs?: number;
	error?: string;
}

export interface AiEditionVfxFrameAnnotation {
	id: string;
	index: number;
	timeSec: number;
	x: number;
	y: number;
	w: number;
	h: number;
	kind: "box" | "point";
	note: string;
}

export interface AiEditionVfxBaseCutInfo {
	filePath: string;
	editFingerprint: string;
	sourceMediaFingerprint?: string;
	bakedAt: string;
	durationSec: number;
	width: number;
	height: number;
	fps: number;
	hasAudio: boolean;
	fileSizeBytes: number;
}

export interface AiEditionVfxPackagedVersion {
	id: string;
	label: string;
	kind: "scene" | "video";
	filePath: string;
	createdAt: string;
	prompt: string;
	summary: string;
	engine: AiEditionVfxEngineId;
	model: string;
	editFingerprint: string;
	sourceMediaFingerprint?: string;
	conversationId: string | null;
	durationSec: number;
	fileSizeBytes: number;
}

export interface AiEditionVfxChatSessionSummary {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	messageCount: number;
}

export type AiEditionVfxEditChangeKind = "none" | "minor_edit" | "new_source";

export interface AiEditionVfxProjectState {
	projectId: string;
	workspaceDir: string;
	baseCut: AiEditionVfxBaseCutInfo | null;
	baseCutStale: boolean;
	editChangeKind: AiEditionVfxEditChangeKind;
	currentEditFingerprint: string;
	currentSourceMediaFingerprint: string;
	versions: AiEditionVfxPackagedVersion[];
	activeVersionId: string | null;
	messages: AiEditionVfxChatMessage[];
	conversationId: string | null;
	sessions: AiEditionVfxChatSessionSummary[];
	historyFeedbackMessages?: string[];
	activeSessionId: string | null;
	engine: AiEditionVfxEngineId;
	model: string;
	running: boolean;
}

export interface AiEditionVfxStyleDistillAddition {
	id: string;
	title: string;
	rule: string;
	reason: string;
}

export interface AiEditionVfxStyleDistillConflict {
	id: string;
	title: string;
	existingRule: string;
	newRule: string;
	resolution: string;
	reason: string;
}

export interface AiEditionVfxStyleDistillResult {
	success: boolean;
	additions: AiEditionVfxStyleDistillAddition[];
	conflicts: AiEditionVfxStyleDistillConflict[];
	ignoredSummary: string[];
	suggestedMergedPrompt: string;
	error?: string;
}

export interface AiEditionVfxExtractCommonRulesResult {
	success: boolean;
	extractedTitles: string[];
	mergedGlobalPrompt: string;
	updatedPresets: Array<{ id: string; prompt: string }>;
	summary?: string;
	error?: string;
}

export type AiEditionVfxEvent =
	| {
			kind: "stage";
			projectId: string;
			stage: "baking" | "running" | "archiving" | "exporting" | "done";
			message: string;
	  }
	| {
			kind: "exportProgress";
			projectId: string;
			frame: number;
			totalFrames: number;
			percent: number;
	  }
	| { kind: "text"; projectId: string; delta: string }
	| { kind: "thinking"; projectId: string; delta: string }
	| { kind: "toolStart"; projectId: string; name: string; args: unknown }
	| { kind: "toolEnd"; projectId: string; name: string; ok: boolean; summary?: string }
	| { kind: "error"; projectId: string; message: string };

export interface NativeBridgeEvent<TPayload = unknown> {
	name: NativeBridgeEventName;
	payload: TPayload;
	meta: NativeBridgeMeta;
}
