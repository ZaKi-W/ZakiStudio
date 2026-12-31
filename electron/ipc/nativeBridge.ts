import { app, dialog, ipcMain, shell } from "electron";
import { documentSchema } from "../../src/lib/ai-edition/schema";
import type { AiEditionChatEvent, AiEditionVfxEvent } from "../../src/native/contracts";
import {
	NATIVE_BRIDGE_CHANNEL,
	NATIVE_BRIDGE_VERSION,
	type NativeBridgeErrorCode,
	type NativeBridgeRequest,
	type NativeBridgeResponse,
	type NativePlatform,
	type ProjectFileResult,
	type ProjectPathResult,
} from "../../src/native/contracts";
import type { ChatEventSink } from "../ai-edition/chat-service";
import type { DocumentService } from "../ai-edition/document-service";
import { type VfxEventSink, VfxPackagingService } from "../ai-edition/vfx-packaging-service";
import { distillVfxStyleFeedback, extractCommonStyleRules } from "../ai-edition/vfx-style-distill";
import {
	type CursorTelemetryLoadResult,
	TelemetryCursorAdapter,
} from "../native-bridge/cursor/telemetryCursorAdapter";
import { AiEditionService } from "../native-bridge/services/aiEditionService";
import { CompositorViewService } from "../native-bridge/services/compositorViewService";
import { CursorService } from "../native-bridge/services/cursorService";
import { MatteService } from "../native-bridge/services/matteService";
import { ProjectService } from "../native-bridge/services/projectService";
import { SystemService } from "../native-bridge/services/systemService";
import { createNativeBridgeState } from "../native-bridge/store";

export interface NativeBridgeContext {
	getPlatform: () => NodeJS.Platform;
	getCurrentProjectPath: () => string | null;
	getCurrentVideoPath: () => string | null;
	saveProjectFile: (
		projectData: unknown,
		suggestedName?: string,
		existingProjectPath?: string,
	) => Promise<ProjectFileResult>;
	loadProjectFile: (projectFolder?: string) => Promise<ProjectFileResult>;
	loadCurrentProjectFile: () => Promise<ProjectFileResult>;
	loadProjectFileFromPath: (path: string) => Promise<ProjectFileResult>;
	setCurrentVideoPath: (path: string) => ProjectPathResult | Promise<ProjectPathResult>;
	getCurrentVideoPathResult: () => ProjectPathResult;
	clearCurrentVideoPath: () => ProjectPathResult;
	resolveAssetBasePath: () => string | null;
	resolveVideoPath: (videoPath?: string | null) => string | null;
	loadCursorRecordingData: (
		videoPath: string,
	) => Promise<import("../../src/native/contracts").CursorRecordingData>;
	loadCursorTelemetry: (videoPath: string) => Promise<CursorTelemetryLoadResult>;
	/**
	 * returns the native (HWND / NSView / xcb_window) handle buffer
	 * for the BrowserWindow that hosts the requesting renderer. Used by the
	 * compositor domain's `createView` to wire the embedded native window
	 * to its D3D11 parent. May return `null` if the sender has no live window
	 * (e.g. mid-teardown), in which case `createView` fails with UNAVAILABLE.
	 */
	getNativeWindowHandle?: (sender: import("electron").WebContents) => Buffer | null;
	getAiEditionDocuments: () => DocumentService;
	/**
	 * Absolute `app.getPath("userData")`. Injected rather than read from `app` here
	 * so the services that own on-disk caches stay testable without Electron.
	 */
	getUserDataDir: () => string;
	getAiEditionLlmConfig: () => Promise<import("../ai-edition/llm-config-store").LlmConfigStore>;
	runAiEditionChat: (
		projectId: string,
		sessionId: string,
		message: string,
		document?: unknown,
		sink?: ChatEventSink,
	) => Promise<import("../../src/native/contracts").AiEditionChatResult>;
	undoAiEditionToolBatch: (
		projectId: string,
		sessionId: string,
	) => import("../../src/native/contracts").AiEditionChatResult;
	rewindToMessage: (
		projectId: string,
		sessionId: string,
		messageId: string,
	) => Promise<
		| {
				success: true;
				prompt: string;
				document: unknown;
				messages: import("../../src/native/contracts").AiEditionChatMessage[];
		  }
		| { success: false; error: string }
	>;
	compactNow: (
		projectId: string,
		sessionId: string,
	) => Promise<import("../../src/native/contracts").AiEditionChatCompactResult | null>;
	getContextUsage: (
		projectId: string,
		sessionId: string,
	) => Promise<import("../../src/native/contracts").AiEditionChatBudget | null>;
	listAiEditionChatSessions: (
		projectId: string,
	) => Promise<import("../../src/native/contracts").AiEditionChatSessionSummary[]>;
	createAiEditionChatSession: (
		projectId: string,
		title?: string,
	) => Promise<import("../../src/native/contracts").AiEditionChatSessionSummary>;
	selectAiEditionChatSession: (
		projectId: string,
		sessionId: string,
	) => Promise<import("../../src/native/contracts").AiEditionChatSession | null>;
	renameAiEditionChatSession: (
		projectId: string,
		sessionId: string,
		title: string,
	) => Promise<import("../../src/native/contracts").AiEditionChatSessionSummary | null>;
	deleteAiEditionChatSession: (projectId: string, sessionId: string) => Promise<boolean>;
}

function normalizePlatform(platform: NodeJS.Platform): NativePlatform {
	if (platform === "darwin" || platform === "win32") {
		return platform;
	}

	return "linux";
}

function createMeta(requestId?: string) {
	return {
		version: NATIVE_BRIDGE_VERSION,
		requestId: requestId || `native-${Date.now()}`,
		timestampMs: Date.now(),
	} as const;
}

function createSuccessResponse<TData>(requestId: string | undefined, data: TData) {
	return {
		ok: true,
		data,
		meta: createMeta(requestId),
	} satisfies NativeBridgeResponse<TData>;
}

function createErrorResponse(
	requestId: string | undefined,
	code: NativeBridgeErrorCode,
	message: string,
	retryable = false,
) {
	return {
		ok: false,
		error: {
			code,
			message,
			retryable,
		},
		meta: createMeta(requestId),
	} satisfies NativeBridgeResponse;
}

/**
 * Strips absolute filesystem paths out of an error message before it crosses to
 * the renderer. Main-process errors quote the path they failed on (`ENOENT: no
 * such file or directory, open 'C:\Users\alice\…'`), and that string is rendered
 * verbatim in toasts and the chat error rail. Keeps the basename, which is the
 * part a user can act on. The full message still goes to the main-process log.
 */
function redactPaths(message: string): string {
	return message
		.replace(/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*([^\\/:*?"<>|\r\n]*)/g, "…\\$1")
		.replace(/\/(?:[^/\0\s'"]+\/)+([^/\0\s'"]*)/g, "…/$1");
}

function isBridgeRequest(value: unknown): value is NativeBridgeRequest {
	if (!value || typeof value !== "object") {
		return false;
	}

	const candidate = value as Partial<NativeBridgeRequest>;
	return typeof candidate.domain === "string" && typeof candidate.action === "string";
}

// build a ChatEventSink that broadcasts each event to the renderer
// that requested the chat run. The webContents may be gone by the time a late
// delta fires (tab closed, window destroyed) — webContents.send throws, so we
// swallow the error to keep the loop running. The renderer treats a missing
// "end of stream" as "the run was abandoned" and shows an inline error.
function buildChatEventSink(sender: Electron.WebContents, sessionId: string): ChatEventSink {
	const send = (payload: AiEditionChatEvent) => {
		try {
			sender.send("ai-edition.chat-event", payload);
		} catch {
			// webContents gone — keep the loop running silently.
		}
	};
	return {
		text: (delta) => send({ kind: "text", sessionId, delta }),
		thinking: (delta) => send({ kind: "thinking", sessionId, delta }),
		toolStart: (name, args) => send({ kind: "toolStart", sessionId, name, args }),
		toolEnd: (name, ok, summary) => send({ kind: "toolEnd", sessionId, name, ok, summary }),
		error: (message) => send({ kind: "error", sessionId, message }),
	};
}

function buildVfxEventSink(sender: Electron.WebContents, projectId: string): VfxEventSink {
	const send = (payload: AiEditionVfxEvent) => {
		try {
			sender.send("ai-edition.vfx-event", payload);
		} catch {
			// webContents gone — keep the loop running silently.
		}
	};
	return {
		stage: (stage, message) => send({ kind: "stage", projectId, stage, message }),
		exportProgress: (progress) =>
			send({
				kind: "exportProgress",
				projectId,
				frame: progress.frame,
				totalFrames: progress.totalFrames,
				percent: progress.percent,
			}),
		text: (delta) => send({ kind: "text", projectId, delta }),
		thinking: (delta) => send({ kind: "thinking", projectId, delta }),
		toolStart: (name, args) => send({ kind: "toolStart", projectId, name, args }),
		toolEnd: (name, ok, summary) => send({ kind: "toolEnd", projectId, name, ok, summary }),
		error: (message) => send({ kind: "error", projectId, message }),
	};
}

export function registerNativeBridgeHandlers(context: NativeBridgeContext) {
	ipcMain.removeHandler(NATIVE_BRIDGE_CHANNEL);

	const platform = normalizePlatform(context.getPlatform());
	const store = createNativeBridgeState(platform);
	let vfxServiceInstance: VfxPackagingService | null = null;
	const getVfxService = () => {
		if (!vfxServiceInstance) {
			vfxServiceInstance = new VfxPackagingService(app.getPath("userData"));
		}
		return vfxServiceInstance;
	};
	const projectService = new ProjectService({
		store,
		getCurrentProjectPath: context.getCurrentProjectPath,
		getCurrentVideoPath: context.getCurrentVideoPath,
		saveProjectFile: context.saveProjectFile,
		loadProjectFile: context.loadProjectFile,
		loadCurrentProjectFile: context.loadCurrentProjectFile,
		loadProjectFileFromPath: context.loadProjectFileFromPath,
		setCurrentVideoPath: context.setCurrentVideoPath,
		getCurrentVideoPathResult: context.getCurrentVideoPathResult,
		clearCurrentVideoPath: context.clearCurrentVideoPath,
	});
	const cursorService = new CursorService({
		store,
		adapter: new TelemetryCursorAdapter({
			loadRecordingData: context.loadCursorRecordingData,
			resolveVideoPath: context.resolveVideoPath,
			loadTelemetry: context.loadCursorTelemetry,
		}),
	});
	const systemService = new SystemService({
		store,
		getPlatform: () => platform,
		getAssetBasePath: context.resolveAssetBasePath,
		getCursorCapabilities: () => cursorService.getCapabilities(),
	});
	const compositorViewService = new CompositorViewService();
	const matteService = new MatteService({
		userDataDir: context.getUserDataDir(),
		platform: context.getPlatform(),
	});
	const aiEditionService = new AiEditionService({
		documents: context.getAiEditionDocuments(),
		// Passed uncalled on purpose — invoking it here would build the store (and
		// hit the macOS Keychain) while wiring the bridge at startup.
		llmConfig: context.getAiEditionLlmConfig,
		runChat: context.runAiEditionChat,
		undoLastToolBatch: context.undoAiEditionToolBatch,
		rewindToMessage: context.rewindToMessage,
		compactNow: context.compactNow,
		getContextUsage: context.getContextUsage,
		listSessions: context.listAiEditionChatSessions,
		createSession: context.createAiEditionChatSession,
		selectSession: context.selectAiEditionChatSession,
		renameSession: context.renameAiEditionChatSession,
		deleteSession: context.deleteAiEditionChatSession,
	});

	ipcMain.handle(NATIVE_BRIDGE_CHANNEL, async (event, request: unknown) => {
		if (!isBridgeRequest(request)) {
			return createErrorResponse(undefined, "INVALID_REQUEST", "Invalid native bridge request.");
		}

		const requestId = request.requestId;
		const domain = request.domain as string;

		try {
			switch (request.domain) {
				case "system": {
					const action = request.action as string;
					switch (request.action) {
						case "getPlatform":
							return createSuccessResponse(requestId, systemService.getPlatform());
						case "getAssetBasePath":
							return createSuccessResponse(requestId, systemService.getAssetBasePath());
						case "getCapabilities":
							return createSuccessResponse(requestId, await systemService.getCapabilities());
						default:
							return createErrorResponse(
								requestId,
								"UNSUPPORTED_ACTION",
								`Unsupported system action: ${action}`,
							);
					}
				}

				case "project": {
					const action = request.action as string;
					switch (request.action) {
						case "getCurrentContext":
							return createSuccessResponse(requestId, projectService.getCurrentContext());
						case "saveProjectFile":
							return createSuccessResponse(
								requestId,
								await projectService.saveProjectFile(
									request.payload.projectData,
									request.payload.suggestedName,
									request.payload.existingProjectPath,
								),
							);
						case "loadProjectFile":
							return createSuccessResponse(
								requestId,
								await projectService.loadProjectFile(request.payload?.projectFolder),
							);
						case "loadCurrentProjectFile":
							return createSuccessResponse(
								requestId,
								await projectService.loadCurrentProjectFile(),
							);
						case "loadProjectFileFromPath":
							return createSuccessResponse(
								requestId,
								await projectService.loadProjectFileFromPath(request.payload.path),
							);
						case "setCurrentVideoPath":
							return createSuccessResponse(
								requestId,
								await projectService.setCurrentVideoPath(request.payload.path),
							);
						case "getCurrentVideoPath":
							return createSuccessResponse(requestId, projectService.getCurrentVideoPath());
						case "clearCurrentVideoPath":
							return createSuccessResponse(requestId, projectService.clearCurrentVideoPath());
						default:
							return createErrorResponse(
								requestId,
								"UNSUPPORTED_ACTION",
								`Unsupported project action: ${action}`,
							);
					}
				}

				case "cursor": {
					const action = request.action as string;
					switch (request.action) {
						case "getCapabilities":
							return createSuccessResponse(requestId, await cursorService.getCapabilities());
						case "getTelemetry":
							return createSuccessResponse(
								requestId,
								await cursorService.getTelemetry(request.payload?.videoPath),
							);
						case "getRecordingData":
							return createSuccessResponse(
								requestId,
								await cursorService.getRecordingData(request.payload?.videoPath),
							);
						default:
							return createErrorResponse(
								requestId,
								"UNSUPPORTED_ACTION",
								`Unsupported cursor action: ${action}`,
							);
					}
				}

				case "compositor": {
					const action = request.action as string;
					switch (request.action) {
						case "createView": {
							const id = compositorViewService.createView(request.payload.rect, {
								screenPath: request.payload.screenPath,
								webcamPath: request.payload.webcamPath,
								cursorPath: request.payload.cursorPath,
							});
							return createSuccessResponse(requestId, { id });
						}
						case "probeBackend":
							// No view needed: the export dialog asks before any preview exists.
							return createSuccessResponse(requestId, {
								backend: compositorViewService.probeBackend(),
							});
						case "setRect":
							compositorViewService.setRect(request.payload.id, request.payload.rect);
							return createSuccessResponse(requestId, { ok: true });
						case "readFrame": {
							// The renderer polls this every rAF tick (~30fps). It passes the
							// generation it last painted as `sinceGen`; native returns `null` when
							// nothing newer exists (idle path — no buffer copy). On a new frame it
							// returns `{ gen, width, height, data }`. The response wrapper does NOT
							// JSON-stringify — `ipcMain.handle` round-trips via structured clone,
							// which preserves the nested `Buffer` in `.data` as binary.
							const frame = compositorViewService.readFrame(
								request.payload.id,
								request.payload.sinceGen,
							);
							return createSuccessResponse(requestId, frame);
						}
						case "setParam":
							compositorViewService.setParam(
								request.payload.id,
								request.payload.key,
								request.payload.value,
							);
							return createSuccessResponse(requestId, { ok: true });
						case "setPlaying":
							compositorViewService.setPlaying(request.payload.id, request.payload.playing);
							return createSuccessResponse(requestId, { ok: true });
						case "presentTime":
							compositorViewService.presentTime(request.payload.id, request.payload.seconds);
							return createSuccessResponse(requestId, { ok: true });
						case "setScene":
							compositorViewService.setScene(request.payload.id, request.payload.sceneJson);
							return createSuccessResponse(requestId, { ok: true });
						case "setActiveClip":
							compositorViewService.setActiveClip(
								request.payload.id,
								request.payload.screenPath,
								request.payload.webcamPath,
								request.payload.webcamOffsetSec,
								request.payload.clipIndex,
								request.payload.sourceTimeSec,
							);
							return createSuccessResponse(requestId, { ok: true });
						case "destroyView":
							compositorViewService.destroyView(request.payload.id);
							return createSuccessResponse(requestId, { ok: true });
						case "exportMulti": {
							const sender = event.sender;
							const stats = await compositorViewService.exportMulti(
								request.payload.clips,
								request.payload.outPath,
								request.payload.sceneJson,
								request.payload.params,
								(frames) => {
									if (!sender.isDestroyed()) {
										sender.send("export:native-progress", frames);
									}
								},
							);
							if (!stats) {
								return createErrorResponse(
									requestId,
									"UNAVAILABLE",
									"Native compositor addon not present.",
								);
							}
							return createSuccessResponse(requestId, stats);
						}
						case "exportGif": {
							const sender = event.sender;
							const stats = await compositorViewService.exportGif(
								request.payload.clips,
								request.payload.outPath,
								request.payload.sceneJson,
								request.payload.params,
								(frames) => {
									if (!sender.isDestroyed()) {
										sender.send("export:native-progress", frames);
									}
								},
							);
							if (!stats) {
								return createErrorResponse(
									requestId,
									"UNAVAILABLE",
									"Native compositor addon not present.",
								);
							}
							return createSuccessResponse(requestId, stats);
						}
						case "cancelExport": {
							const cancelled = compositorViewService.cancelExport();
							return createSuccessResponse(requestId, { cancelled });
						}
						default:
							return createErrorResponse(
								requestId,
								"UNSUPPORTED_ACTION",
								`Unsupported compositor action: ${action}`,
							);
					}
				}

				case "matte": {
					const action = request.action as string;
					switch (request.action) {
						case "capabilities":
							return createSuccessResponse(requestId, await matteService.capabilities());
						case "probe":
							return createSuccessResponse(
								requestId,
								await matteService.probe(request.payload.sourcePath),
							);
						case "generate": {
							// Progress is pushed on the same webContents that asked for the job. A
							// window closed mid-run must not take the generation down with it, so
							// the send is guarded exactly like the export progress callback.
							const sender = event.sender;
							return createSuccessResponse(
								requestId,
								await matteService.generate(
									request.payload.sourcePath,
									request.payload.longEdgePx,
									(progress) => {
										if (!sender.isDestroyed()) {
											sender.send("matte.progress", progress);
										}
									},
								),
							);
						}
						case "cancel":
							return createSuccessResponse(requestId, matteService.cancel(request.payload.jobId));
						case "ensureModel":
							return createSuccessResponse(requestId, await matteService.ensureModel());
						default:
							return createErrorResponse(
								requestId,
								"UNSUPPORTED_ACTION",
								`Unsupported matte action: ${action}`,
							);
					}
				}

				case "aiEdition": {
					const action = request.action as string;
					switch (request.action) {
						case "document.listProjects":
							return createSuccessResponse(requestId, await aiEditionService.listProjects());
						case "document.get":
							return createSuccessResponse(
								requestId,
								await aiEditionService.get(request.payload.projectId),
							);
						case "document.create":
							return createSuccessResponse(
								requestId,
								await aiEditionService.create(request.payload?.title),
							);
						case "document.save":
							return createSuccessResponse(
								requestId,
								await aiEditionService.save(request.payload.document),
							);
						case "document.delete":
							return createSuccessResponse(
								requestId,
								await aiEditionService.deleteProject(request.payload.projectId),
							);
						case "document.addAsset":
							return createSuccessResponse(
								requestId,
								await aiEditionService.addAsset(
									request.payload.projectId,
									request.payload.path,
									request.payload.label,
								),
							);
						case "document.removeAsset":
							return createSuccessResponse(
								requestId,
								await aiEditionService.removeAsset(
									request.payload.projectId,
									request.payload.assetId,
								),
							);
						case "llm.getSnapshot":
							return createSuccessResponse(
								requestId,
								await aiEditionService.llmGetSnapshot(request.payload?.probeCodexPath),
							);
						case "llm.setConfig":
							return createSuccessResponse(
								requestId,
								await aiEditionService.llmSetConfig(request.payload.config),
							);
						case "llm.setApiKey":
							return createSuccessResponse(
								requestId,
								await aiEditionService.llmSetApiKey(
									request.payload.providerId,
									request.payload.apiKey,
								),
							);
						case "llm.removeApiKey":
							return createSuccessResponse(
								requestId,
								await aiEditionService.llmRemoveApiKey(request.payload.providerId),
							);
						case "llm.disconnect":
							return createSuccessResponse(
								requestId,
								await aiEditionService.llmDisconnect(request.payload.providerId),
							);
						case "llm.listProviderModels":
							return createSuccessResponse(
								requestId,
								await aiEditionService.llmListProviderModels(
									request.payload.providerId,
									request.payload.executablePath,
								),
							);
						case "chat.run": {
							const sessionId = request.payload.sessionId;
							const sink = buildChatEventSink(event.sender, sessionId);
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatRun(
									request.payload.projectId,
									sessionId,
									request.payload.message,
									request.payload.document,
									sink,
								),
							);
						}
						case "chat.undoLastBatch":
							return createSuccessResponse(
								requestId,
								aiEditionService.chatUndoLastBatch(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "chat.listSessions":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatListSessions(request.payload.projectId),
							);
						case "chat.createSession":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatCreateSession(
									request.payload.projectId,
									request.payload.title,
								),
							);
						case "chat.selectSession":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatSelectSession(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "chat.renameSession":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatRenameSession(
									request.payload.projectId,
									request.payload.sessionId,
									request.payload.title,
								),
							);
						case "chat.deleteSession":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatDeleteSession(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "chat.budget":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatBudget(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "chat.compact":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatCompact(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "chat.rewind":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatRewindToMessage(
									request.payload.projectId,
									request.payload.sessionId,
									request.payload.messageId,
								),
							);
						case "chat.contextUsage":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatContextUsage(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "vfx.getState": {
							const doc = documentSchema.parse(request.payload.document);
							return createSuccessResponse(
								requestId,
								await getVfxService().getState(request.payload.projectId, doc),
							);
						}
						case "vfx.prepareBaseCut": {
							const doc = documentSchema.parse(request.payload.document);
							const sink = buildVfxEventSink(event.sender, request.payload.projectId);
							await getVfxService().prepareBaseCut(request.payload.projectId, doc, {
								force: request.payload.force,
								sink,
							});
							return createSuccessResponse(
								requestId,
								await getVfxService().getState(request.payload.projectId, doc),
							);
						}
						case "vfx.run": {
							const doc = documentSchema.parse(request.payload.document);
							const sink = buildVfxEventSink(event.sender, request.payload.projectId);
							let executablePath: string | undefined;
							try {
								const snapshot = await aiEditionService.llmGetSnapshot();
								executablePath =
									snapshot.providerConfigs?.[request.payload.engine]?.executablePath ??
									snapshot.credentialSummary.find((c) => c.providerId === request.payload.engine)
										?.executablePath ??
									undefined;
							} catch {
								// Fall back to default binary discovery
							}
							return createSuccessResponse(
								requestId,
								await getVfxService().runPackagingTurn({
									projectId: request.payload.projectId,
									document: doc,
									prompt: request.payload.prompt,
									engine: request.payload.engine,
									model: request.payload.model,
									executablePath,
									reasoningEffort: request.payload.reasoningEffort,
									newConversation: request.payload.newConversation,
									freeformMode: request.payload.freeformMode,
									adaptExisting: request.payload.adaptExisting,
									instruction: request.payload.instruction,
									displayMessage: request.payload.displayMessage,
									annotations: request.payload.annotations,
									sink,
								}),
							);
						}
						case "vfx.cancel":
							return createSuccessResponse(requestId, {
								cancelled: getVfxService().cancelRun(request.payload.projectId),
							});
						case "vfx.selectVersion": {
							const doc = documentSchema.parse(request.payload.document);
							return createSuccessResponse(
								requestId,
								await getVfxService().selectVersion(
									request.payload.projectId,
									doc,
									request.payload.versionId,
								),
							);
						}
						case "vfx.deleteVersion": {
							const doc = documentSchema.parse(request.payload.document);
							return createSuccessResponse(
								requestId,
								await getVfxService().deleteVersion(
									request.payload.projectId,
									doc,
									request.payload.versionId,
								),
							);
						}
						case "vfx.resetSession": {
							const doc = documentSchema.parse(request.payload.document);
							return createSuccessResponse(
								requestId,
								await getVfxService().resetSession(request.payload.projectId, doc),
							);
						}
						case "vfx.selectSession": {
							const doc = documentSchema.parse(request.payload.document);
							return createSuccessResponse(
								requestId,
								await getVfxService().selectSession(
									request.payload.projectId,
									doc,
									request.payload.sessionId,
								),
							);
						}
						case "vfx.deleteSession": {
							const doc = documentSchema.parse(request.payload.document);
							return createSuccessResponse(
								requestId,
								await getVfxService().deleteSession(
									request.payload.projectId,
									doc,
									request.payload.sessionId,
								),
							);
						}
						case "vfx.exportVersion": {
							const defaultName = request.payload.defaultFileName?.trim() || "packaged-video.mp4";
							const saveRes = await dialog.showSaveDialog({
								title: "导出 AI 特效包装成片",
								defaultPath: defaultName.endsWith(".mp4") ? defaultName : `${defaultName}.mp4`,
								filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
							});
							if (saveRes.canceled || !saveRes.filePath) {
								return createSuccessResponse(requestId, { success: false, canceled: true });
							}
							const sink = buildVfxEventSink(event.sender, request.payload.projectId);
							return createSuccessResponse(
								requestId,
								await getVfxService().exportVersionToPath(
									request.payload.projectId,
									request.payload.versionId,
									saveRes.filePath,
									sink,
									{ fpsPolicy: request.payload.fpsPolicy },
								),
							);
						}
						case "vfx.cancelExport":
							return createSuccessResponse(requestId, {
								cancelled: getVfxService().cancelExport(request.payload.projectId),
							});
						case "vfx.openWorkspace": {
							const dir = getVfxService().getWorkspaceDir(request.payload.projectId);
							await shell.openPath(dir);
							return createSuccessResponse(requestId, { success: true, path: dir });
						}
						case "vfx.distillStyle": {
							let executablePath: string | undefined;
							try {
								const snapshot = await aiEditionService.llmGetSnapshot();
								executablePath =
									snapshot.providerConfigs?.[request.payload.engine]?.executablePath ??
									snapshot.credentialSummary.find((c) => c.providerId === request.payload.engine)
										?.executablePath ??
									undefined;
							} catch {
								// Fall back to default binary discovery
							}
							return createSuccessResponse(
								requestId,
								await distillVfxStyleFeedback({
									presetName: request.payload.presetName,
									existingPrompt: request.payload.existingPrompt,
									feedbackMessages: request.payload.feedbackMessages,
									engine: request.payload.engine,
									model: request.payload.model,
									executablePath,
								}),
							);
						}
						case "vfx.extractCommonRules": {
							let executablePath: string | undefined;
							try {
								const snapshot = await aiEditionService.llmGetSnapshot();
								executablePath =
									snapshot.providerConfigs?.[request.payload.engine]?.executablePath ??
									snapshot.credentialSummary.find((c) => c.providerId === request.payload.engine)
										?.executablePath ??
									undefined;
							} catch {
								// Fall back to default binary discovery
							}
							return createSuccessResponse(
								requestId,
								await extractCommonStyleRules({
									existingGlobalPrompt: request.payload.existingGlobalPrompt,
									presets: request.payload.presets,
									engine: request.payload.engine,
									model: request.payload.model,
									executablePath,
								}),
							);
						}
						case "chat.compactNow":
							return createSuccessResponse(
								requestId,
								await aiEditionService.chatCompactNow(
									request.payload.projectId,
									request.payload.sessionId,
								),
							);
						case "captions.translate":
							return createSuccessResponse(
								requestId,
								await aiEditionService.captionsTranslate({
									segments: request.payload.segments,
									targetLanguage: request.payload.targetLanguage,
									sourceLanguage: request.payload.sourceLanguage,
								}),
							);
						case "timeline.analyzeSmartMarkers":
							return createSuccessResponse(
								requestId,
								await aiEditionService.analyzeSmartMarkers(request.payload),
							);
						case "captions.proofread":
							return createSuccessResponse(
								requestId,
								await aiEditionService.captionsProofread({
									segments: request.payload.segments,
									language: request.payload.language,
									vocabulary: request.payload.vocabulary,
								}),
							);
						default:
							return createErrorResponse(
								requestId,
								"UNSUPPORTED_ACTION",
								`Unsupported aiEdition action: ${action}`,
							);
					}
				}

				default:
					return createErrorResponse(
						requestId,
						"UNSUPPORTED_ACTION",
						`Unsupported bridge domain: ${domain}`,
					);
			}
		} catch (error) {
			// Not retryable by default: most failures here are permanent (a missing
			// file, a bad payload, an unavailable addon), and a blanket `true` tells
			// the client to spin on them. The message keeps the reason but drops any
			// absolute path — it crosses to the renderer and ends up in UI strings.
			console.error(`native bridge ${domain}.${request.action} failed:`, error);
			return createErrorResponse(
				requestId,
				"INTERNAL_ERROR",
				redactPaths(error instanceof Error ? error.message : "Unknown native bridge error."),
			);
		}
	});
}
