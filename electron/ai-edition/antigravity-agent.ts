// ZakiStudio chat agent bridge powered by the user's local Antigravity (`agy`) CLI.
//
// Used in the editor's chat sidebar when `antigravity-cli` is selected as the
// active provider. Passes a compact snapshot of the live AxcutDocument +
// transcript into `agy -p --output-format stream-json` and executes any
// validated `zakistudio-tools` JSON blocks through `executeAgentTool` (respecting
// `editsAllowed`).

import type { AxcutDocument } from "../../src/lib/ai-edition/schema";
import { executeAgentTool, isMutatingTool } from "./agent-tools";
import { runAntigravityTurn } from "./antigravity-cli";
import { buildCodexTurnPrompt } from "./codex-agent";
import {
	buildSystemPrompt,
	type CursorTelemetryReader,
	type OpenScreenAgentSink,
	TOOL_DESCRIPTIONS,
} from "./deep-agent/service";

export interface InvokeAntigravityAgentArgs {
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

export interface InvokeAntigravityAgentResult {
	document: AxcutDocument;
	mutated: boolean;
	text: string;
	reason?: string;
}

interface ParsedToolAction {
	tool: string;
	args?: Record<string, unknown>;
}

const TOOL_BLOCK_RE = /```zakistudio-tools\s*([\s\S]*?)```/gi;

export function extractZakiStudioToolActions(text: string): {
	actions: ParsedToolAction[];
	cleanedText: string;
} {
	const actions: ParsedToolAction[] = [];
	const cleaned = text
		.replace(TOOL_BLOCK_RE, (_full, body: string) => {
			try {
				const parsed = JSON.parse(body.trim()) as unknown;
				const list = Array.isArray(parsed) ? parsed : [parsed];
				for (const item of list) {
					if (
						item &&
						typeof item === "object" &&
						typeof (item as ParsedToolAction).tool === "string"
					) {
						actions.push({
							tool: (item as ParsedToolAction).tool,
							args:
								(item as ParsedToolAction).args &&
								typeof (item as ParsedToolAction).args === "object"
									? ((item as ParsedToolAction).args as Record<string, unknown>)
									: {},
						});
					}
				}
			} catch {
				// Ignore malformed JSON blocks; keep conversational response intact.
			}
			return "";
		})
		.trim();
	return { actions, cleanedText: cleaned };
}

export async function invokeAntigravityAgent(
	args: InvokeAntigravityAgentArgs,
): Promise<InvokeAntigravityAgentResult> {
	const editsAllowed = args.editsAllowed !== false;
	let currentDoc = args.document;
	let mutated = false;

	const docSnapshot = executeAgentTool(currentDoc, "getCurrentDocument", "{}", {
		editsAllowed: true,
	}).resultJson;
	const transcriptSnapshot = executeAgentTool(currentDoc, "getTranscript", "{}", {
		editsAllowed: true,
	}).resultJson;

	const toolList = Object.entries(TOOL_DESCRIPTIONS)
		.filter(([name]) => name !== "inspectVideoFrames")
		.map(([name, desc]) => `- ${name}: ${desc}`)
		.join("\n");

	const prompt = [
		buildSystemPrompt({ editsAllowed }),
		"",
		"IMPORTANT RUNTIME NOTE (ZakiStudio Chat Mode via Antigravity CLI):",
		"- Do NOT call local filesystem or shell tools for timeline edits in chat mode.",
		"- The live project snapshot and transcript are already provided below.",
		"- If you want ZakiStudio to execute timeline/document edits, append ONE fenced block at the end of your reply in this exact format:",
		"```zakistudio-tools",
		'[{"tool": "addZoom", "args": {"startSec": 2, "endSec": 5, "depth": 3}}]',
		"```",
		"- Keep your conversational explanation concise and in the user's language.",
		"",
		"Available ZakiStudio document tools:",
		toolList,
		"",
		"Current document snapshot (JSON):",
		docSnapshot,
		"",
		"Current transcript snapshot (JSON):",
		transcriptSnapshot.slice(0, 28_000),
		"",
		buildCodexTurnPrompt(args.history, args.userMessage),
	].join("\n");

	const turn = await runAntigravityTurn({
		prompt,
		model: args.model,
		executablePath: args.executablePath,
		reasoningEffort: args.reasoningEffort,
		disableSlashCommands: true,
		timeoutMs: 180_000,
		sink: {
			text: (delta) => args.sink.text(delta),
			thinking: (delta) => args.sink.thinking(delta),
			error: (msg) => args.sink.error(msg),
		},
	});

	if (!turn.ok) {
		return {
			document: currentDoc,
			mutated: false,
			text: turn.text,
			reason: turn.error ?? "Antigravity CLI request failed.",
		};
	}

	const { actions, cleanedText } = extractZakiStudioToolActions(turn.text);
	for (const action of actions) {
		if (!editsAllowed && isMutatingTool(action.tool)) {
			args.sink.toolStart(action.tool, action.args ?? {});
			args.sink.toolEnd(action.tool, false, "Project edits are disabled");
			continue;
		}
		args.sink.toolStart(action.tool, action.args ?? {});
		const exec = executeAgentTool(currentDoc, action.tool, JSON.stringify(action.args ?? {}), {
			editsAllowed,
		});
		if (exec.document && editsAllowed) {
			currentDoc = exec.document;
			mutated = true;
		}
		args.sink.toolEnd(action.tool, exec.ok, exec.summary);
	}

	return {
		document: currentDoc,
		mutated,
		text: cleanedText || turn.text,
	};
}
