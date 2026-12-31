import {
	type AiEditionAssetResult,
	type AiEditionCaptionProofreadResult,
	type AiEditionCaptionTranslateResult,
	type AiEditionChatBudget,
	type AiEditionChatCompactResult,
	type AiEditionChatResult,
	type AiEditionChatRewindResult,
	type AiEditionChatSession,
	type AiEditionChatSessionSummary,
	type AiEditionDocumentResult,
	type AiEditionLlmConfig,
	type AiEditionLlmDisconnectResult,
	type AiEditionLlmProviderModelsResult,
	type AiEditionLlmSnapshot,
	type AiEditionProjectSummary,
	type AiEditionVfxEngineId,
	type AiEditionVfxExtractCommonRulesResult,
	type AiEditionVfxFrameAnnotation,
	type AiEditionVfxPackagedVersion,
	type AiEditionVfxProjectState,
	type AiEditionVfxStyleDistillResult,
	type CursorCapabilities,
	type CursorRecordingData,
	type CursorTelemetryPoint,
	type MatteCancelResult,
	type MatteCapabilities,
	type MatteGenerateResult,
	type MatteModelStatus,
	type MatteProbeResult,
	NATIVE_BRIDGE_CHANNEL,
	type NativeBridgeRequest,
	type NativeBridgeResponse,
	type NativePlatform,
	type ProjectContext,
	type ProjectFileResult,
	type ProjectPathResult,
	type SmartMarkerRequest,
	type SmartMarkerResult,
	type SystemCapabilities,
} from "./contracts";

function createRequestId() {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}

	return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getElectronBridge() {
	if (!window.electronAPI?.invokeNativeBridge) {
		throw new Error(
			`Native bridge unavailable. Expected ${NATIVE_BRIDGE_CHANNEL} transport in preload.`,
		);
	}

	return window.electronAPI.invokeNativeBridge;
}

export async function invokeNativeBridge<TData = unknown>(
	request: NativeBridgeRequest,
): Promise<NativeBridgeResponse<TData>> {
	const invoke = getElectronBridge();
	return invoke({
		...request,
		requestId: request.requestId ?? createRequestId(),
	});
}

export async function requireNativeBridgeData<TData>(request: NativeBridgeRequest): Promise<TData> {
	const response = await invokeNativeBridge<TData>(request);
	if (!response.ok) {
		throw new Error(response.error.message);
	}

	return response.data;
}

export const nativeBridgeClient = {
	rawInvoke: invokeNativeBridge,
	system: {
		getPlatform: () =>
			requireNativeBridgeData<NativePlatform>({
				domain: "system",
				action: "getPlatform",
			}),
		getAssetBasePath: () =>
			requireNativeBridgeData<string | null>({
				domain: "system",
				action: "getAssetBasePath",
			}),
		getCapabilities: () =>
			requireNativeBridgeData<SystemCapabilities>({
				domain: "system",
				action: "getCapabilities",
			}),
	},
	project: {
		getCurrentContext: () =>
			requireNativeBridgeData<ProjectContext>({
				domain: "project",
				action: "getCurrentContext",
			}),
		saveProjectFile: (projectData: unknown, suggestedName?: string, existingProjectPath?: string) =>
			requireNativeBridgeData<ProjectFileResult>({
				domain: "project",
				action: "saveProjectFile",
				payload: {
					projectData,
					suggestedName,
					existingProjectPath,
				},
			}),
		loadProjectFile: (projectFolder?: string) =>
			requireNativeBridgeData<ProjectFileResult>({
				domain: "project",
				action: "loadProjectFile",
				payload: { projectFolder },
			}),
		loadCurrentProjectFile: () =>
			requireNativeBridgeData<ProjectFileResult>({
				domain: "project",
				action: "loadCurrentProjectFile",
			}),
		loadProjectFileFromPath: (path: string) =>
			requireNativeBridgeData<ProjectFileResult>({
				domain: "project",
				action: "loadProjectFileFromPath",
				payload: { path },
			}),
		setCurrentVideoPath: (path: string) =>
			requireNativeBridgeData<ProjectPathResult>({
				domain: "project",
				action: "setCurrentVideoPath",
				payload: { path },
			}),
		getCurrentVideoPath: () =>
			requireNativeBridgeData<ProjectPathResult>({
				domain: "project",
				action: "getCurrentVideoPath",
			}),
		clearCurrentVideoPath: () =>
			requireNativeBridgeData<ProjectPathResult>({
				domain: "project",
				action: "clearCurrentVideoPath",
			}),
	},
	cursor: {
		getCapabilities: () =>
			requireNativeBridgeData<CursorCapabilities>({
				domain: "cursor",
				action: "getCapabilities",
			}),
		getRecordingData: (videoPath?: string) =>
			requireNativeBridgeData<CursorRecordingData>({
				domain: "cursor",
				action: "getRecordingData",
				payload: videoPath ? { videoPath } : {},
			}),
		getTelemetry: (videoPath?: string) =>
			requireNativeBridgeData<CursorTelemetryPoint[]>({
				domain: "cursor",
				action: "getTelemetry",
				payload: videoPath ? { videoPath } : {},
			}),
	},
	matte: {
		getCapabilities: () =>
			requireNativeBridgeData<MatteCapabilities>({
				domain: "matte",
				action: "capabilities",
			}),
		probe: (sourcePath: string) =>
			requireNativeBridgeData<MatteProbeResult>({
				domain: "matte",
				action: "probe",
				payload: { sourcePath },
			}),
		generate: (sourcePath: string, longEdgePx?: number) =>
			requireNativeBridgeData<MatteGenerateResult>({
				domain: "matte",
				action: "generate",
				payload: longEdgePx === undefined ? { sourcePath } : { sourcePath, longEdgePx },
			}),
		cancel: (jobId: string) =>
			requireNativeBridgeData<MatteCancelResult>({
				domain: "matte",
				action: "cancel",
				payload: { jobId },
			}),
		ensureModel: () =>
			requireNativeBridgeData<MatteModelStatus>({
				domain: "matte",
				action: "ensureModel",
			}),
	},
	aiEdition: {
		listProjects: () =>
			requireNativeBridgeData<AiEditionProjectSummary[]>({
				domain: "aiEdition",
				action: "document.listProjects",
			}),
		get: (projectId: string) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "document.get",
				payload: { projectId },
			}),
		create: (title?: string) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "document.create",
				payload: { title },
			}),
		save: (document: unknown) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "document.save",
				payload: { document },
			}),
		delete: (projectId: string) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "document.delete",
				payload: { projectId },
			}),
		addAsset: (projectId: string, path: string, label?: string) =>
			requireNativeBridgeData<AiEditionAssetResult>({
				domain: "aiEdition",
				action: "document.addAsset",
				payload: { projectId, path, label },
			}),
		removeAsset: (projectId: string, assetId: string) =>
			requireNativeBridgeData<AiEditionAssetResult>({
				domain: "aiEdition",
				action: "document.removeAsset",
				payload: { projectId, assetId },
			}),
		llmGetSnapshot: (probe?: { probeCodexPath: string }) =>
			requireNativeBridgeData<AiEditionLlmSnapshot>({
				domain: "aiEdition",
				action: "llm.getSnapshot",
				payload: probe,
			}),
		llmSetConfig: (config: AiEditionLlmConfig) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "llm.setConfig",
				payload: { config },
			}),
		llmSetApiKey: (providerId: string, apiKey: string) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "llm.setApiKey",
				payload: { providerId, apiKey },
			}),
		llmRemoveApiKey: (providerId: string) =>
			requireNativeBridgeData<AiEditionDocumentResult>({
				domain: "aiEdition",
				action: "llm.removeApiKey",
				payload: { providerId },
			}),
		llmDisconnect: (providerId: string) =>
			requireNativeBridgeData<AiEditionLlmDisconnectResult>({
				domain: "aiEdition",
				action: "llm.disconnect",
				payload: { providerId },
			}),
		llmListProviderModels: (providerId: string, executablePath?: string) =>
			requireNativeBridgeData<AiEditionLlmProviderModelsResult>({
				domain: "aiEdition",
				action: "llm.listProviderModels",
				payload: { providerId, executablePath },
			}),
		chatRun: (
			projectId: string,
			sessionId: string,
			message: string,
			document?: unknown,
		): Promise<AiEditionChatResult> =>
			requireNativeBridgeData<AiEditionChatResult>({
				domain: "aiEdition",
				action: "chat.run",
				payload: { projectId, sessionId, message, document },
			}),
		chatUndoLastBatch: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<AiEditionChatResult>({
				domain: "aiEdition",
				action: "chat.undoLastBatch",
				payload: { projectId, sessionId },
			}),
		chatListSessions: (projectId: string) =>
			requireNativeBridgeData<AiEditionChatSessionSummary[]>({
				domain: "aiEdition",
				action: "chat.listSessions",
				payload: { projectId },
			}),
		chatCreateSession: (projectId: string, title?: string) =>
			requireNativeBridgeData<AiEditionChatSessionSummary>({
				domain: "aiEdition",
				action: "chat.createSession",
				payload: { projectId, title },
			}),
		chatSelectSession: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<AiEditionChatSession | null>({
				domain: "aiEdition",
				action: "chat.selectSession",
				payload: { projectId, sessionId },
			}),
		chatRenameSession: (projectId: string, sessionId: string, title: string) =>
			requireNativeBridgeData<AiEditionChatSessionSummary | null>({
				domain: "aiEdition",
				action: "chat.renameSession",
				payload: { projectId, sessionId, title },
			}),
		chatDeleteSession: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<{ success: boolean }>({
				domain: "aiEdition",
				action: "chat.deleteSession",
				payload: { projectId, sessionId },
			}),
		chatBudget: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<AiEditionChatBudget | null>({
				domain: "aiEdition",
				action: "chat.budget",
				payload: { projectId, sessionId },
			}),
		chatCompact: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<AiEditionChatCompactResult | null>({
				domain: "aiEdition",
				action: "chat.compact",
				payload: { projectId, sessionId },
			}),
		chatRewind: (projectId: string, sessionId: string, messageId: string) =>
			requireNativeBridgeData<AiEditionChatRewindResult | { success: false; error: string }>({
				domain: "aiEdition",
				action: "chat.rewind",
				payload: { projectId, sessionId, messageId },
			}),
		chatContextUsage: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<AiEditionChatBudget | null>({
				domain: "aiEdition",
				action: "chat.contextUsage",
				payload: { projectId, sessionId },
			}),
		chatCompactNow: (projectId: string, sessionId: string) =>
			requireNativeBridgeData<AiEditionChatCompactResult | null>({
				domain: "aiEdition",
				action: "chat.compactNow",
				payload: { projectId, sessionId },
			}),
		/** Translate transcript segments for the caption layer through the
		 *  configured chat provider. Returns segmentId → translated text; the
		 *  caller stores it in the caption translation layer. */
		translateCaptions: (input: {
			segments: Array<{ id: string; text: string }>;
			targetLanguage: string;
			sourceLanguage?: string;
		}) =>
			requireNativeBridgeData<AiEditionCaptionTranslateResult>({
				domain: "aiEdition",
				action: "captions.translate",
				payload: input,
			}),
		analyzeSmartMarkers: (payload: SmartMarkerRequest) =>
			requireNativeBridgeData<SmartMarkerResult>({
				domain: "aiEdition",
				action: "timeline.analyzeSmartMarkers",
				payload,
			}),
		/** Proofread transcript segments through the configured AI provider.
		 *  Returns a sparse segmentId -> corrected text map. */
		proofreadCaptions: (input: {
			segments: Array<{ id: string; text: string }>;
			language?: string;
			vocabulary?: string;
		}) =>
			requireNativeBridgeData<AiEditionCaptionProofreadResult>({
				domain: "aiEdition",
				action: "captions.proofread",
				payload: input,
			}),
		vfxGetState: (projectId: string, document: unknown) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.getState",
				payload: { projectId, document },
			}),
		vfxPrepareBaseCut: (projectId: string, document: unknown, force?: boolean) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.prepareBaseCut",
				payload: { projectId, document, force },
			}),
		vfxRun: (payload: {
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
		}) =>
			requireNativeBridgeData<{
				success: boolean;
				state: AiEditionVfxProjectState;
				version?: AiEditionVfxPackagedVersion;
				error?: string;
			}>({
				domain: "aiEdition",
				action: "vfx.run",
				payload,
			}),
		vfxCancel: (projectId: string) =>
			requireNativeBridgeData<{ cancelled: boolean }>({
				domain: "aiEdition",
				action: "vfx.cancel",
				payload: { projectId },
			}),
		vfxSelectVersion: (projectId: string, document: unknown, versionId: string | null) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.selectVersion",
				payload: { projectId, document, versionId },
			}),
		vfxDeleteVersion: (projectId: string, document: unknown, versionId: string) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.deleteVersion",
				payload: { projectId, document, versionId },
			}),
		vfxResetSession: (projectId: string, document: unknown) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.resetSession",
				payload: { projectId, document },
			}),
		vfxSelectSession: (projectId: string, document: unknown, sessionId: string) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.selectSession",
				payload: { projectId, document, sessionId },
			}),
		vfxDeleteSession: (projectId: string, document: unknown, sessionId: string) =>
			requireNativeBridgeData<AiEditionVfxProjectState>({
				domain: "aiEdition",
				action: "vfx.deleteSession",
				payload: { projectId, document, sessionId },
			}),
		vfxExportVersion: (
			projectId: string,
			versionId: string | null,
			defaultFileName?: string,
			fpsPolicy?: "source" | "30" | "60",
		) =>
			requireNativeBridgeData<{
				success: boolean;
				canceled?: boolean;
				outputPath?: string;
				error?: string;
			}>({
				domain: "aiEdition",
				action: "vfx.exportVersion",
				payload: { projectId, versionId, defaultFileName, fpsPolicy },
			}),
		vfxCancelExport: (projectId: string) =>
			requireNativeBridgeData<{ cancelled: boolean }>({
				domain: "aiEdition",
				action: "vfx.cancelExport",
				payload: { projectId },
			}),
		vfxOpenWorkspace: (projectId: string) =>
			requireNativeBridgeData<{ success: boolean; path: string }>({
				domain: "aiEdition",
				action: "vfx.openWorkspace",
				payload: { projectId },
			}),
		vfxDistillStyle: (payload: {
			presetName: string;
			existingPrompt: string;
			feedbackMessages: string[];
			engine: AiEditionVfxEngineId;
			model?: string;
		}) =>
			requireNativeBridgeData<AiEditionVfxStyleDistillResult>({
				domain: "aiEdition",
				action: "vfx.distillStyle",
				payload,
			}),
		vfxExtractCommonRules: (payload: {
			existingGlobalPrompt: string;
			presets: Array<{ id: string; name: string; prompt: string }>;
			engine: AiEditionVfxEngineId;
			model?: string;
		}) =>
			requireNativeBridgeData<AiEditionVfxExtractCommonRulesResult>({
				domain: "aiEdition",
				action: "vfx.extractCommonRules",
				payload,
			}),
	},
};
