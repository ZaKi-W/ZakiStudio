import { documentSchema } from "../../../src/lib/ai-edition/schema";
import type {
	AiEditionAssetResult,
	AiEditionCaptionProofreadResult,
	AiEditionCaptionTranslateResult,
	AiEditionChatBudget,
	AiEditionChatCompactResult,
	AiEditionChatMessage,
	AiEditionChatResult,
	AiEditionChatRewindResult,
	AiEditionChatSession,
	AiEditionChatSessionSummary,
	AiEditionDocumentResult,
	AiEditionLlmConfig,
	AiEditionLlmDisconnectResult,
	AiEditionLlmSnapshot,
	AiEditionProjectSummary,
	SmartMarkerRequest,
	SmartMarkerResult,
} from "../../../src/native/contracts";
import type { CaptionTranslateSegment } from "../../ai-edition/caption-translate";
import type { ChatEventSink } from "../../ai-edition/chat-service";
import type { DocumentService } from "../../ai-edition/document-service";
import type { LlmConfigStore, LlmCredential } from "../../ai-edition/llm-config-store";
import { PROVIDER_DEFINITIONS } from "../../ai-edition/provider-registry";

export interface AiEditionServiceOptions {
	documents: DocumentService;
	/**
	 * A factory, not an instance: building `LlmConfigStore` does two sync
	 * readFileSync plus a `safeStorage` decrypt, and on macOS that decrypt is
	 * backed by a Keychain item — so resolving it while wiring the bridge made
	 * every app launch prompt for Keychain access, including for users who never
	 * open the AI layer. The caller memoises, so this still yields one instance.
	 * Nothing here may call it at construction time; every use sits behind a
	 * method the renderer has to invoke first.
	 */
	llmConfig: () => Promise<LlmConfigStore>;
	runChat: (
		projectId: string,
		sessionId: string,
		message: string,
		document?: unknown,
		sink?: ChatEventSink,
	) => Promise<AiEditionChatResult>;
	rewindToMessage: (
		projectId: string,
		sessionId: string,
		messageId: string,
	) => Promise<
		| {
				success: true;
				prompt: string;
				document: unknown;
				messages: AiEditionChatMessage[];
		  }
		| { success: false; error: string }
	>;
	compactNow: (projectId: string, sessionId: string) => Promise<AiEditionChatCompactResult | null>;
	getContextUsage: (
		projectId: string,
		sessionId: string,
	) => Promise<{
		usedTokens: number;
		budgetTokens: number;
		ratio: number;
		fillPercent: number;
	} | null>;
	// ponytail: legacy per-batch undo retired in favor of per-message rewind.
	// Kept on the surface for IPC compatibility; always returns success=false.
	undoLastToolBatch: (projectId: string, sessionId: string) => AiEditionChatResult;
	listSessions: (projectId: string) => Promise<AiEditionChatSessionSummary[]>;
	createSession: (projectId: string, title?: string) => Promise<AiEditionChatSessionSummary>;
	selectSession: (projectId: string, sessionId: string) => Promise<AiEditionChatSession | null>;
	renameSession: (
		projectId: string,
		sessionId: string,
		title: string,
	) => Promise<AiEditionChatSessionSummary | null>;
	deleteSession: (projectId: string, sessionId: string) => Promise<boolean>;
}

export class AiEditionService {
	constructor(private readonly options: AiEditionServiceOptions) {}

	private llmConfigPromise: Promise<LlmConfigStore> | null = null;

	/**
	 * Resolves the store on first use, then holds it — `llmGetSnapshot` alone
	 * reads it once per provider definition. See `AiEditionServiceOptions.llmConfig`.
	 */
	private getLlmConfig(): Promise<LlmConfigStore> {
		if (!this.llmConfigPromise) {
			this.llmConfigPromise = this.options.llmConfig();
		}
		return this.llmConfigPromise;
	}

	async listProjects(): Promise<AiEditionProjectSummary[]> {
		return this.options.documents.listProjects();
	}

	async get(projectId: string): Promise<AiEditionDocumentResult> {
		try {
			const document = await this.options.documents.getProject(projectId);
			return { success: true, document };
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async create(title?: string): Promise<AiEditionDocumentResult> {
		try {
			const document = await this.options.documents.createProject(title ?? "");
			return { success: true, document };
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async save(document: unknown): Promise<AiEditionDocumentResult> {
		try {
			const parsed = documentSchema.parse(document);
			const saved = await this.options.documents.saveProject(parsed);
			return { success: true, document: saved };
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async deleteProject(projectId: string): Promise<AiEditionDocumentResult> {
		try {
			await this.options.documents.deleteProject(projectId);
			return { success: true };
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async addAsset(projectId: string, path: string, label?: string): Promise<AiEditionAssetResult> {
		const document = await this.options.documents.addAsset(projectId, { path, label });
		const assetId = document.project.primaryAssetId ?? document.assets.at(-1)?.id ?? "";
		return { assetId, document };
	}

	async removeAsset(projectId: string, assetId: string): Promise<AiEditionAssetResult> {
		const document = await this.options.documents.removeAsset(projectId, assetId);
		return { assetId, document };
	}

	async llmGetSnapshot(probeCodexPath?: string): Promise<AiEditionLlmSnapshot> {
		const llmConfig = await this.getLlmConfig();
		const config = llmConfig.getConfig();
		const providerConfigs = llmConfig.getProviderConfigs();
		const credentialSummary: AiEditionLlmSnapshot["credentialSummary"] = [];
		const connectedProviders: string[] = [];
		for (const def of PROVIDER_DEFINITIONS) {
			if (def.authKind === "local-cli" && def.id === "codex-cli") {
				const { probeCodexStatus } = await import("../../ai-edition/codex-app-server");
				const customPath = providerConfigs["codex-cli"]?.executablePath;
				const status = await probeCodexStatus(probeCodexPath ?? customPath, {
					bypassCache: probeCodexPath !== undefined,
				});
				if (status.connected) connectedProviders.push(def.id);
				credentialSummary.push({
					providerId: def.id,
					connected: status.connected,
					authKind: def.authKind,
					credentialKind: status.connected ? "codex" : null,
					detail: status.detail,
					executablePath: status.executablePath,
				});
				continue;
			}
			if (def.authKind === "local-cli" && def.id === "antigravity-cli") {
				const { probeAntigravityStatus } = await import("../../ai-edition/antigravity-cli");
				const customPath = providerConfigs["antigravity-cli"]?.executablePath;
				const status = await probeAntigravityStatus(probeCodexPath ?? customPath, {
					bypassCache: probeCodexPath !== undefined,
				});
				if (status.connected) connectedProviders.push(def.id);
				credentialSummary.push({
					providerId: def.id,
					connected: status.connected,
					authKind: def.authKind,
					credentialKind: status.connected ? "antigravity" : null,
					detail: status.detail,
					executablePath: status.executablePath,
				});
				continue;
			}
			const resolved = llmConfig.getCredential(def.id, def.envKeys);
			const connected = Boolean(resolved);
			if (connected) connectedProviders.push(def.id);
			credentialSummary.push({
				providerId: def.id,
				connected,
				authKind: def.authKind,
				credentialKind: resolved ? resolved.entry.kind : null,
			});
		}
		return {
			config,
			providerConfigs,
			connectedProviders,
			availableProviders: PROVIDER_DEFINITIONS.map((d) => ({
				id: d.id,
				label: d.label,
				authKind: d.authKind,
			})),
			credentialSummary,
		};
	}

	async llmSetConfig(config: AiEditionLlmConfig): Promise<AiEditionDocumentResult> {
		try {
			await (await this.getLlmConfig()).setConfig(config);
			if (config.provider === "codex-cli") {
				const { clearCodexStatusCache } = await import("../../ai-edition/codex-app-server");
				clearCodexStatusCache();
			}
			if (config.provider === "antigravity-cli") {
				const { clearAntigravityStatusCache } = await import("../../ai-edition/antigravity-cli");
				clearAntigravityStatusCache();
			}
			return { success: true };
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async llmSetApiKey(providerId: string, apiKey: string): Promise<AiEditionDocumentResult> {
		try {
			const entry: LlmCredential = { kind: "api-key", apiKey };
			await (await this.getLlmConfig()).setCredential(providerId, entry);
			return { success: true };
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async llmRemoveApiKey(providerId: string): Promise<AiEditionDocumentResult> {
		try {
			await (await this.getLlmConfig()).removeCredential(providerId);
			return { success: true };
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async llmDisconnect(providerId: string): Promise<AiEditionLlmDisconnectResult> {
		const llmConfig = await this.getLlmConfig();
		await llmConfig.removeCredential(providerId);
		const active = llmConfig.getConfig();
		if (active?.provider === providerId) {
			await llmConfig.setConfig({
				provider: "",
				model: "",
			});
		}
		return { success: true, snapshot: await this.llmGetSnapshot() };
	}

	async llmListProviderModels(
		providerId: string,
		executablePath?: string,
	): Promise<{ models: string[]; error?: string }> {
		try {
			const {
				listAnthropicModels,
				listGoogleModels,
				listMistralModels,
				listOpenAiCompatibleModels,
				listOpenRouterModels,
				probeMiniMaxModels,
			} = await import("../../ai-edition/llm-provider-auth");
			const llmConfig = await this.getLlmConfig();
			const def = PROVIDER_DEFINITIONS.find((d) => d.id === providerId);
			if (!def) return { models: [], error: `Unknown provider ${providerId}` };
			const config = llmConfig.getConfig();
			if (providerId === "codex-cli") {
				const { listCodexModels } = await import("../../ai-edition/codex-app-server");
				const customPath = config?.provider === "codex-cli" ? config.executablePath : undefined;
				return { models: await listCodexModels(executablePath ?? customPath) };
			}
			if (providerId === "antigravity-cli") {
				const { listAntigravityModels } = await import("../../ai-edition/antigravity-cli");
				const customPath =
					config?.provider === "antigravity-cli" ? config.executablePath : undefined;
				return { models: await listAntigravityModels(executablePath ?? customPath) };
			}
			const cred = llmConfig.getCredential(providerId, def.envKeys);
			if (!cred) return { models: [], error: "Not connected" };
			const baseUrl = (config?.provider === providerId ? config.baseUrl : undefined) ?? def.baseUrl;

			if (providerId === "anthropic") {
				return { models: await listAnthropicModels(cred.value) };
			}
			if (providerId === "google") {
				return { models: await listGoogleModels(cred.value) };
			}
			if (providerId === "mistral") {
				return { models: await listMistralModels(cred.value) };
			}
			if (providerId === "openrouter") {
				return { models: await listOpenRouterModels() };
			}
			if (providerId === "minimax" || providerId === "minimax-token-plan") {
				return { models: await probeMiniMaxModels(cred.value, baseUrl) };
			}
			if (providerId === "openai" || providerId === "openai-compatible") {
				if (!baseUrl) return { models: [], error: "Missing base URL" };
				return { models: await listOpenAiCompatibleModels(baseUrl, cred.value) };
			}
			return { models: [], error: `Provider ${providerId} does not expose a dynamic model list` };
		} catch (error) {
			return { models: [], error: error instanceof Error ? error.message : String(error) };
		}
	}

	async chatRun(
		projectId: string,
		sessionId: string,
		message: string,
		document?: unknown,
		sink?: ChatEventSink,
	): Promise<AiEditionChatResult> {
		return this.options.runChat(projectId, sessionId, message, document, sink);
	}

	chatUndoLastBatch(_projectId: string, _sessionId: string): AiEditionChatResult {
		return { success: false, error: "Per-tool-batch undo retired in favor of per-message rewind." };
	}

	async chatRewindToMessage(
		projectId: string,
		sessionId: string,
		messageId: string,
	): Promise<AiEditionChatRewindResult | { success: false; error: string }> {
		return this.options.rewindToMessage(projectId, sessionId, messageId);
	}

	async chatContextUsage(
		projectId: string,
		sessionId: string,
	): Promise<AiEditionChatBudget | null> {
		return this.options.getContextUsage(projectId, sessionId);
	}

	chatCompactNow(projectId: string, sessionId: string): Promise<AiEditionChatCompactResult | null> {
		return this.options.compactNow(projectId, sessionId);
	}

	async chatListSessions(projectId: string): Promise<AiEditionChatSessionSummary[]> {
		return this.options.listSessions(projectId);
	}

	async chatCreateSession(projectId: string, title?: string): Promise<AiEditionChatSessionSummary> {
		return this.options.createSession(projectId, title);
	}

	async chatSelectSession(
		projectId: string,
		sessionId: string,
	): Promise<AiEditionChatSession | null> {
		return this.options.selectSession(projectId, sessionId);
	}

	async chatRenameSession(
		projectId: string,
		sessionId: string,
		title: string,
	): Promise<AiEditionChatSessionSummary | null> {
		return this.options.renameSession(projectId, sessionId, title);
	}

	async chatDeleteSession(projectId: string, sessionId: string): Promise<{ success: boolean }> {
		return { success: await this.options.deleteSession(projectId, sessionId) };
	}

	async chatMessages(projectId: string, sessionId: string): Promise<AiEditionChatMessage[]> {
		const session = await this.options.selectSession(projectId, sessionId);
		return session?.messages ?? [];
	}

	async chatBudget(projectId: string, sessionId: string): Promise<AiEditionChatBudget | null> {
		const usage = await this.options.getContextUsage(projectId, sessionId);
		if (!usage) return null;
		return {
			usedTokens: usage.usedTokens,
			budgetTokens: usage.budgetTokens,
			ratio: usage.ratio,
			fillPercent: usage.fillPercent,
		};
	}

	async chatCompact(
		projectId: string,
		sessionId: string,
	): Promise<AiEditionChatCompactResult | null> {
		const result = await this.options.compactNow(projectId, sessionId);
		if (!result) return null;
		return result;
	}

	/**
	 * Translate transcript segments for the caption layer, using whichever
	 * provider/model the chat is already configured with. Returns a plain
	 * `segmentId → text` map: the caller writes it into the document's caption
	 * translation layer, so nothing here can touch the transcript SSOT.
	 */
	async captionsTranslate(input: {
		segments: CaptionTranslateSegment[];
		targetLanguage: string;
		sourceLanguage?: string;
	}): Promise<AiEditionCaptionTranslateResult> {
		const llmConfig = await this.getLlmConfig();
		const config = llmConfig.getConfig();
		if (!config) {
			return {
				success: false,
				segments: {},
				error: "No AI provider is configured. Connect one in the agent settings first.",
			};
		}
		const def = PROVIDER_DEFINITIONS.find((d) => d.id === config.provider);
		const credential = def ? llmConfig.getCredential(def.id, def.envKeys) : null;
		const translateModel = config.proofreadModel?.trim() || config.model;
		const { translateCaptionSegments } = await import("../../ai-edition/caption-translate");
		const result = await translateCaptionSegments({
			segments: input.segments,
			targetLanguage: input.targetLanguage,
			sourceLanguage: input.sourceLanguage,
			provider: config.provider,
			model: translateModel,
			apiKey: credential?.value ?? "",
			baseUrl: config.baseUrl,
			executablePath: config.executablePath,
			reasoningEffort: def?.supportsReasoningEffort ? "low" : undefined,
		});
		return { ...result, model: translateModel };
	}

	async analyzeSmartMarkers({ inputs }: SmartMarkerRequest): Promise<SmartMarkerResult> {
		const llmConfig = await this.getLlmConfig();
		const config = llmConfig.getConfig();
		if (!config) throw new Error("SMART_MARKERS_NO_PROVIDER");
		const def = PROVIDER_DEFINITIONS.find((d) => d.id === config.provider);
		const credential = def ? llmConfig.getCredential(def.id, def.envKeys) : null;
		const { analyzeSmartMarkers } = await import("../../ai-edition/timeline-smart-markers");
		return analyzeSmartMarkers({
			inputs,
			provider: config.provider,
			model: config.model,
			apiKey: credential?.value ?? "",
			baseUrl: config.baseUrl,
			executablePath: config.executablePath,
			reasoningEffort: config.reasoningEffort,
		});
	}

	/**
	 * Proofread transcript segments for ASR errors using whichever provider/model
	 * is currently configured (including local Codex CLI). Returns a sparse
	 * `segmentId -> corrected text` map for segments that changed.
	 */
	async captionsProofread(input: {
		segments: CaptionTranslateSegment[];
		language?: string;
		vocabulary?: string;
	}): Promise<AiEditionCaptionProofreadResult> {
		const llmConfig = await this.getLlmConfig();
		const config = llmConfig.getConfig();
		if (!config) {
			return {
				success: false,
				segments: {},
				error: "No AI provider is configured. Connect one in the agent settings first.",
			};
		}
		const def = PROVIDER_DEFINITIONS.find((d) => d.id === config.provider);
		const credential = def ? llmConfig.getCredential(def.id, def.envKeys) : null;
		const proofreadModel = config.proofreadModel?.trim() || config.model;
		const { proofreadCaptionSegments } = await import("../../ai-edition/caption-proofread");
		const result = await proofreadCaptionSegments({
			segments: input.segments,
			language: input.language,
			vocabulary: input.vocabulary,
			provider: config.provider,
			model: proofreadModel,
			apiKey: credential?.value ?? "",
			baseUrl: config.baseUrl,
			executablePath: config.executablePath,
			// Proofreading is a lightweight pattern-matching pass — always use low
			// reasoning effort when supported so it stays fast and doesn't overthink.
			reasoningEffort: def?.supportsReasoningEffort ? "low" : undefined,
		});
		return { ...result, model: proofreadModel };
	}
}
