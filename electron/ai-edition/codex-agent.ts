// ZakiStudio agent bridge powered by the user's local `codex app-server`.
//
// Exposes the exact same document-editing toolset (`agent-tools.ts`) and system
// prompt (`deep-agent/service.ts`) via `codex app-server`'s native `dynamicTools`
// + `item/tool/call` callback mechanism, so the user can edit timelines inside
// ZakiStudio using their local `codex login` ChatGPT subscription quota.

import { z } from "zod";
import type { AxcutDocument } from "../../src/lib/ai-edition/schema";
import {
	addAnnotationArgs,
	addCameraFullscreenArgs,
	addMotionGraphicArgs,
	addMotionGraphicsArgs,
	addSpeedArgs,
	addTilt3DArgs,
	addTrimArgs,
	addTrimsArgs,
	addZoomArgs,
	addZoomsArgs,
	type CursorTelemetryLoad,
	executeAgentTool,
	getCursorTrackArgs,
	getTranscriptArgs,
	inspectVideoFramesArgs,
	moveClipArgs,
	removeClipArgs,
	removeModifierArgs,
	removeTrimArgs,
	replaceTimelineArgs,
	resolveCursorAssetId,
	setAnnotationArgs,
	setCameraFullscreenArgs,
	setClipRangeArgs,
	setMotionGraphicArgs,
	setSpeedArgs,
	setTrimArgs,
	setVideoStyleArgs,
	setZoomArgs,
} from "./agent-tools";
import {
	CodexAppServerClient,
	type CodexDynamicToolCallParams,
	type CodexDynamicToolCallResponse,
	type CodexDynamicToolOutputItem,
	type CodexDynamicToolSpec,
} from "./codex-app-server";
import { findCodexBinary } from "./codex-discovery";
import {
	buildSystemPrompt,
	type CursorTelemetryReader,
	type OpenScreenAgentSink,
	TOOL_DESCRIPTIONS,
} from "./deep-agent/service";
import { extractVideoAudioDataUrl, extractVideoFrames } from "./video-inspector";

const TOOL_SCHEMAS: ReadonlyArray<readonly [string, z.ZodType]> = [
	["getCurrentDocument", z.object({})],
	["getTranscript", getTranscriptArgs],
	["getCursorTrack", getCursorTrackArgs],
	["inspectVideoFrames", inspectVideoFramesArgs],
	["addTrim", addTrimArgs],
	["addTrims", addTrimsArgs],
	["setTrim", setTrimArgs],
	["setClipRange", setClipRangeArgs],
	["moveClip", moveClipArgs],
	["replaceTimeline", replaceTimelineArgs],
	["addZoom", addZoomArgs],
	["addZooms", addZoomsArgs],
	["setZoom", setZoomArgs],
	["addTilt3D", addTilt3DArgs],
	["setVideoStyle", setVideoStyleArgs],
	["addSpeed", addSpeedArgs],
	["setSpeed", setSpeedArgs],
	["addAnnotation", addAnnotationArgs],
	["setAnnotation", setAnnotationArgs],
	["addMotionGraphic", addMotionGraphicArgs],
	["addMotionGraphics", addMotionGraphicsArgs],
	["setMotionGraphic", setMotionGraphicArgs],
	["addCameraFullscreen", addCameraFullscreenArgs],
	["setCameraFullscreen", setCameraFullscreenArgs],
	["removeTrim", removeTrimArgs],
	["removeModifier", removeModifierArgs],
	["removeClip", removeClipArgs],
];

/** Converts ZakiStudio's Zod tool schemas to `codex app-server` DynamicToolSpec entries. */
export function buildCodexDynamicTools(): CodexDynamicToolSpec[] {
	return TOOL_SCHEMAS.map(([name, schema]) => {
		const raw = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
		const { $schema: _ignored, ...inputSchema } = raw;
		return {
			type: "function",
			name,
			description: TOOL_DESCRIPTIONS[name] ?? name,
			inputSchema: {
				type: "object",
				properties: {},
				...inputSchema,
			},
		};
	});
}

/**
 * Formats prior conversation turns into a compact transcript prefix when
 * running on a fresh ephemeral Codex thread, preserving rewind & compaction
 * semantics from `chat-service.ts`.
 */
export function buildCodexTurnPrompt(
	history: Array<{ role: "user" | "assistant" | "system"; content: string }>,
	userMessage: string,
): string {
	// `chat-service.ts` pushes the current user message onto session.messages
	// before building `history`, so strip the trailing duplicate if present.
	const prior =
		history.length > 0 &&
		history[history.length - 1]?.role === "user" &&
		history[history.length - 1]?.content === userMessage
			? history.slice(0, -1)
			: history;

	if (prior.length === 0) return userMessage;

	const lines = prior.map((entry) => {
		const label =
			entry.role === "assistant" ? "Assistant" : entry.role === "system" ? "System" : "User";
		return `${label}: ${entry.content}`;
	});
	return [
		"Previous conversation context in this ZakiStudio editing session:",
		...lines,
		"",
		`Current user request:\n${userMessage}`,
	].join("\n\n");
}

async function probeCursorTelemetry(
	document: AxcutDocument,
	cursor: CursorTelemetryReader | undefined,
): Promise<Record<string, boolean> | undefined> {
	if (!cursor?.probe) return undefined;
	const entries = await Promise.all(
		document.assets.map(async (asset) => {
			try {
				const has = await cursor.probe?.({
					assetId: asset.id,
					originalPath: asset.originalPath ?? null,
				});
				return [asset.id, Boolean(has)] as const;
			} catch {
				return [asset.id, false] as const;
			}
		}),
	);
	return Object.fromEntries(entries);
}

async function loadCursorTelemetry(
	document: AxcutDocument,
	args: unknown,
	cursor: CursorTelemetryReader | undefined,
): Promise<CursorTelemetryLoad> {
	const requested = (args as { assetId?: unknown } | null)?.assetId;
	const assetId = resolveCursorAssetId(document, typeof requested === "string" ? requested : null);
	if (!assetId) return { status: "unavailable", assetId: null };
	if (!cursor) return { status: "unavailable", assetId };
	const asset = document.assets.find((a) => a.id === assetId);
	try {
		return await cursor.read({ assetId, originalPath: asset?.originalPath ?? null });
	} catch (error) {
		return {
			status: "unavailable",
			assetId,
			note: `Cursor telemetry could not be read: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export interface InvokeCodexAgentArgs {
	document: AxcutDocument;
	model?: string;
	executablePath?: string;
	reasoningEffort?: string;
	history: Array<{ role: "user" | "assistant" | "system"; content: string }>;
	userMessage: string;
	sink: OpenScreenAgentSink;
	editsAllowed?: boolean;
	cursor?: CursorTelemetryReader;
}

export interface InvokeCodexAgentResult {
	document: AxcutDocument;
	mutated: boolean;
	text: string;
	reason?: string;
}

/** Extracts final assistant message text from a `turn/completed` payload as fallback. */
function extractTurnCompletedText(turn: unknown): string {
	if (!turn || typeof turn !== "object") return "";
	const items = (turn as { items?: unknown[] }).items;
	if (!Array.isArray(items)) return "";
	const chunks: string[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { type?: string; text?: string };
		if (rec.type === "agentMessage" && typeof rec.text === "string" && rec.text) {
			chunks.push(rec.text);
		}
	}
	return chunks.join("\n").trim();
}

export async function invokeCodexAgent(
	args: InvokeCodexAgentArgs,
): Promise<InvokeCodexAgentResult> {
	const editsAllowed = args.editsAllowed !== false;
	const executablePath = await findCodexBinary({ customPath: args.executablePath });
	if (!executablePath) {
		const reason = args.executablePath?.trim()
			? `Codex CLI not found at "${args.executablePath.trim()}". Check Settings → AI.`
			: "Codex CLI not found. Install @openai/codex and run `codex login`, or set its path in Settings → AI.";
		args.sink.error(reason);
		return { document: args.document, mutated: false, text: "", reason };
	}

	const availableByAssetId = await probeCursorTelemetry(args.document, args.cursor);
	let workingDocument = args.document;
	let mutated = false;
	let streamedText = "";

	const client = new CodexAppServerClient({ executablePath });

	try {
		await client.initialize();
		const accountResp = await client.readAccount();
		if (!accountResp.account) {
			const reason =
				"Local Codex CLI is not signed in. Run `codex login` in your terminal to use your ChatGPT subscription.";
			args.sink.error(reason);
			return { document: workingDocument, mutated: false, text: "", reason };
		}

		client.setHandlers({
			onNotification: (notification) => {
				const params = (notification.params ?? {}) as Record<string, unknown>;
				if (notification.method === "item/agentMessage/delta") {
					const delta = typeof params.delta === "string" ? params.delta : "";
					if (delta) {
						streamedText += delta;
						args.sink.text(delta);
					}
					return;
				}
				if (
					notification.method === "item/reasoning/textDelta" ||
					notification.method === "item/reasoning/summaryTextDelta"
				) {
					const delta = typeof params.delta === "string" ? params.delta : "";
					if (delta) args.sink.thinking(delta);
					return;
				}
			},
			onServerRequest: async (request) => {
				if (request.method === "item/tool/call") {
					const callParams = request.params as CodexDynamicToolCallParams;
					const toolName = callParams.tool;
					const rawArgs = callParams.arguments ?? {};
					args.sink.toolStart(toolName, rawArgs);

					if (toolName === "inspectVideoFrames") {
						const parsedArgs = inspectVideoFramesArgs.safeParse(
							typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs,
						);
						const reqArgs = parsedArgs.success
							? parsedArgs.data
							: { maxFrames: 6, includeAudio: true };
						const assetId =
							reqArgs.assetId ??
							workingDocument.project.primaryAssetId ??
							workingDocument.assets[0]?.id;
						const asset = workingDocument.assets.find((a) => a.id === assetId);
						if (!asset?.originalPath) {
							args.sink.toolEnd(toolName, false);
							return {
								contentItems: [
									{
										type: "inputText",
										text: JSON.stringify({
											error: "No local video file path available to inspect.",
										}),
									},
								],
								success: false,
							};
						}
						const extracted = await extractVideoFrames(
							asset.originalPath,
							asset.durationSec ?? 15,
							{ timestampsSec: reqArgs.timestampsSec, maxFrames: reqArgs.maxFrames },
						);
						const audioDataUrl =
							supportsAudio && reqArgs.includeAudio
								? await extractVideoAudioDataUrl(asset.originalPath)
								: null;
						const contentItems: CodexDynamicToolOutputItem[] = [
							{
								type: "inputText",
								text: JSON.stringify({
									assetId: asset.id,
									durationSec: asset.durationSec,
									frameTimestampsSec: extracted.frames.map((f) => f.timestampSec),
									audioAttached: Boolean(audioDataUrl),
									...(extracted.error ? { warning: extracted.error } : {}),
								}),
							},
							...extracted.frames.map(
								(frame): CodexDynamicToolOutputItem => ({
									type: "inputImage",
									imageUrl: frame.dataUrl,
								}),
							),
							...(audioDataUrl ? [{ type: "inputAudio" as const, audioUrl: audioDataUrl }] : []),
						];
						const ok = extracted.frames.length > 0;
						args.sink.toolEnd(
							toolName,
							ok,
							ok
								? `inspected ${extracted.frames.length} video frames${audioDataUrl ? " + audio" : ""}`
								: undefined,
						);
						const response: CodexDynamicToolCallResponse = { contentItems, success: ok };
						return response;
					}

					const load =
						toolName === "getCursorTrack"
							? await loadCursorTelemetry(workingDocument, rawArgs, args.cursor)
							: undefined;
					const execution = executeAgentTool(
						workingDocument,
						toolName,
						typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs),
						{
							editsAllowed,
							cursorTelemetry: { availableByAssetId, load },
						},
					);
					if (execution.document) {
						workingDocument = execution.document;
						mutated = true;
					}
					args.sink.toolEnd(toolName, execution.ok, execution.summary);

					const response: CodexDynamicToolCallResponse = {
						contentItems: [{ type: "inputText", text: execution.resultJson }],
						success: execution.ok,
					};
					return response;
				}

				// ZakiStudio's video editor should only operate through its dynamic
				// document tools, never run shell commands or modify disk files.
				if (
					request.method === "item/commandExecution/requestApproval" ||
					request.method === "item/fileChange/requestApproval" ||
					request.method === "execCommandApproval" ||
					request.method === "applyPatchApproval"
				) {
					return { decision: "decline" };
				}

				throw new Error(`Unsupported codex server request: ${request.method}`);
			},
		});

		const systemPrompt = [
			buildSystemPrompt({ editsAllowed }),
			"",
			"Important: You are running inside ZakiStudio as a video-editing assistant. Only use the provided ZakiStudio video-editing tools (getCurrentDocument, getTranscript, getCursorTrack, addTrim, addTrims, addZoom, etc.). Do not run shell commands or inspect local files.",
		].join("\n");

		let resolvedModel = args.model?.trim() || null;
		let supportsAudio = false;
		try {
			const modelResp = await client.listModels();
			const visible = (modelResp.data ?? []).filter((m) => !m.hidden);
			if (!resolvedModel) {
				const defaultEntry = visible.find((m) => m.isDefault) ?? visible[0];
				if (defaultEntry) {
					resolvedModel = defaultEntry.model || defaultEntry.id || null;
				}
			}
			const matched = visible.find((m) => m.model === resolvedModel || m.id === resolvedModel);
			supportsAudio = Boolean(matched?.inputModalities?.includes("audio"));
		} catch {
			// Fall back to Codex CLI's own configured default if model/list fails.
		}

		const dynamicTools = buildCodexDynamicTools();
		const { thread } = await client.startThread({
			model: resolvedModel,
			baseInstructions: systemPrompt,
			dynamicTools,
			ephemeral: true,
			approvalPolicy: "never",
			sandbox: "read-only",
			// Avoid booting unrelated global MCP servers from ~/.codex/config.toml
			// during ZakiStudio editing turns; ZakiStudio supplies its own dynamicTools.
			config: { mcp_servers: {} },
		});

		const turnPrompt = buildCodexTurnPrompt(args.history, args.userMessage);
		const completedTurn = await client.runTurn({
			threadId: thread.id,
			text: turnPrompt,
			model: resolvedModel,
			effort: args.reasoningEffort ?? null,
		});

		const finalText = streamedText.trim() || extractTurnCompletedText(completedTurn);
		if (!streamedText.trim() && finalText) {
			args.sink.text(finalText);
		}

		return {
			document: workingDocument,
			mutated,
			text: finalText,
			reason: finalText ? undefined : "Codex returned an empty response.",
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		args.sink.error(reason);
		return { document: args.document, mutated: false, text: "", reason };
	} finally {
		await client.close();
	}
}

export interface RunCodexTextCompletionArgs {
	systemPrompt: string;
	userPrompt: string;
	model?: string;
	reasoningEffort?: string;
	binaryPath?: string;
	signal?: AbortSignal;
}

/**
 * Runs a single tool-free text completion turn against the user's local
 * `codex app-server`. Used for structured background tasks like subtitle
 * proofreading or translation when `codex-cli` is the active provider.
 */
export async function runCodexTextCompletion(args: RunCodexTextCompletionArgs): Promise<string> {
	const binaryPath = await findCodexBinary({ customPath: args.binaryPath });
	if (!binaryPath) {
		throw new Error("Codex CLI not found on this machine. Install it and run `codex login` first.");
	}

	const client = new CodexAppServerClient({ executablePath: binaryPath });
	let streamedText = "";

	try {
		await client.initialize();
		const accountResp = await client.readAccount();
		if (!accountResp.account) {
			throw new Error(
				"Local Codex CLI is not signed in. Run `codex login` in your terminal to use your ChatGPT subscription.",
			);
		}

		client.setHandlers({
			onNotification: (notification) => {
				const params = (notification.params ?? {}) as Record<string, unknown>;
				if (notification.method === "item/agentMessage/delta") {
					const delta = typeof params.delta === "string" ? params.delta : "";
					if (delta) streamedText += delta;
					return;
				}
			},
			onServerRequest: async (request) => {
				if (
					request.method === "item/commandExecution/requestApproval" ||
					request.method === "item/fileChange/requestApproval" ||
					request.method === "execCommandApproval" ||
					request.method === "applyPatchApproval"
				) {
					return { decision: "decline" };
				}
				throw new Error(`Unsupported codex server request: ${request.method}`);
			},
		});

		let resolvedModel = args.model?.trim() || null;
		if (!resolvedModel) {
			try {
				const modelResp = await client.listModels();
				const visible = (modelResp.data ?? []).filter((m) => !m.hidden);
				const defaultEntry = visible.find((m) => m.isDefault) ?? visible[0];
				if (defaultEntry) {
					resolvedModel = defaultEntry.model || defaultEntry.id || null;
				}
			} catch {
				// Fall back to Codex CLI's default.
			}
		}

		const { thread } = await client.startThread({
			model: resolvedModel,
			baseInstructions: args.systemPrompt,
			dynamicTools: [],
			ephemeral: true,
			approvalPolicy: "never",
			sandbox: "read-only",
			config: { mcp_servers: {} },
		});

		const completedTurn = await client.runTurn({
			threadId: thread.id,
			text: args.userPrompt,
			signal: args.signal,
			model: resolvedModel,
			effort: args.reasoningEffort ?? null,
		});

		const finalText = streamedText.trim() || extractTurnCompletedText(completedTurn);
		if (!finalText) {
			throw new Error("Codex returned an empty response.");
		}
		return finalText;
	} finally {
		await client.close();
	}
}
