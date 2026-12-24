// Local Antigravity (`agy`) CLI client.
//
// Drives the user's locally installed and signed-in `agy` CLI using its official
// non-interactive `stream-json` mode (`agy -p --output-format stream-json`),
// supporting model discovery (`agy models`), live streaming of thinking/text/tool
// steps, multi-turn conversation resumption (`--conversation`), and cancellation.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { buildAntigravitySpawnEnv, findAntigravityBinary } from "./antigravity-discovery";
import type { OpenScreenAgentSink } from "./deep-agent/service";

const execFileAsync = promisify(execFile);

export interface AntigravityStatus {
	installed: boolean;
	connected: boolean;
	executablePath: string | null;
	detail: string;
}

export interface AntigravityModelEntry {
	id: string;
	displayName: string;
}

export interface RunAntigravityTurnOptions {
	prompt: string;
	executablePath?: string;
	model?: string;
	reasoningEffort?: string;
	cwd?: string;
	addDirs?: string[];
	conversationId?: string;
	dangerouslySkipPermissions?: boolean;
	disableSlashCommands?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
	sink?: Partial<OpenScreenAgentSink>;
}

export interface RunAntigravityTurnResult {
	ok: boolean;
	text: string;
	conversationId: string | null;
	exitCode: number | null;
	error?: string;
}

const DEFAULT_FALLBACK_MODELS: AntigravityModelEntry[] = [
	{ id: "gemini-4-neon-medium", displayName: "Gemini 4 Neon (Medium)" },
	{ id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
	{ id: "gemini-4-carbon-medium", displayName: "Gemini 4 Carbon (Medium)" },
	{ id: "gemini-4-hydrogen-medium", displayName: "Gemini 4 Hydrogen (Medium)" },
	{ id: "claude-opus-5-5-medium", displayName: "Claude Opus 5.5 (Medium)" },
	{ id: "claude-sonnet-5-5-medium", displayName: "Claude Sonnet 5.5 (Medium)" },
];

const AGY_SUPPORTED_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

// Strip ANSI escape sequences and spinner carriage returns from CLI stdout.
function stripAnsi(raw: string): string {
	let result = "";
	for (let i = 0; i < raw.length; i += 1) {
		if (raw.charCodeAt(i) === 0x1b && raw[i + 1] === "[") {
			let j = i + 2;
			while (j < raw.length && !/[a-zA-Z]/.test(raw[j] ?? "")) {
				j += 1;
			}
			i = j;
			continue;
		}
		result += raw[i] ?? "";
	}
	return result;
}

/**
 * Parses `agy models` stdout into structured model entries.
 * Each valid line has the form `<model-id>   <Human Readable Display Name>`.
 */
export function parseAntigravityModelsOutput(raw: string): AntigravityModelEntry[] {
	const cleaned = stripAnsi(raw);
	const models: AntigravityModelEntry[] = [];
	const seen = new Set<string>();

	for (const rawLine of cleaned.split(/\r?\n/)) {
		// Handle spinner segments separated by `\r`: take the last non-empty segment.
		const segments = rawLine.split("\r").filter((s) => s.trim().length > 0);
		const line = (segments.at(-1) ?? "").trim();
		if (!line) continue;
		if (/fetching available models/i.test(line)) continue;

		const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,})(?:\t+|\s{2,})(.+)$/.exec(line);
		if (!match) continue;
		const id = match[1]?.trim() ?? "";
		const displayName = match[2]?.trim() ?? id;
		if (!id || seen.has(id)) continue;
		seen.add(id);
		models.push({ id, displayName });
	}
	return models;
}

const STATUS_CACHE_TTL_MS = 15_000;
let cachedStatus: { key: string; value: AntigravityStatus; expiresAt: number } | null = null;
let cachedModels: { key: string; value: AntigravityModelEntry[]; expiresAt: number } | null = null;

export function clearAntigravityStatusCache(): void {
	cachedStatus = null;
	cachedModels = null;
}

/**
 * Probes the local `agy` CLI binary and checks whether it is signed in and able
 * to list models. Cached briefly so opening Settings / GlobalModelSwitcher
 * stays responsive.
 */
export async function probeAntigravityStatus(
	customPath?: string,
	options: { bypassCache?: boolean } = {},
): Promise<AntigravityStatus> {
	const cacheKey = customPath?.trim() ?? "";
	if (
		!options.bypassCache &&
		cachedStatus &&
		cachedStatus.key === cacheKey &&
		Date.now() < cachedStatus.expiresAt
	) {
		return cachedStatus.value;
	}

	const executablePath = await findAntigravityBinary({ customPath });
	if (!executablePath) {
		const status: AntigravityStatus = {
			installed: false,
			connected: false,
			executablePath: null,
			detail: cacheKey
				? `Antigravity CLI not found at "${cacheKey}".`
				: "Antigravity CLI (`agy`) not found. Install `agy` and run `agy login`.",
		};
		cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
		return status;
	}

	try {
		const env = buildAntigravitySpawnEnv(executablePath);
		const { stdout, stderr } = await execFileAsync(executablePath, ["models"], {
			env: env as NodeJS.ProcessEnv,
			timeout: 18_000,
			maxBuffer: 2 * 1024 * 1024,
		});
		const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
		const models = parseAntigravityModelsOutput(stdout ?? "");
		if (models.length > 0) {
			cachedModels = {
				key: executablePath,
				value: models,
				expiresAt: Date.now() + 60_000,
			};
			const status: AntigravityStatus = {
				installed: true,
				connected: true,
				executablePath,
				detail: `Connected (${models.length} models available)`,
			};
			cachedStatus = {
				key: cacheKey,
				value: status,
				expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
			};
			return status;
		}

		const needsLogin = /not signed in|login|authenticate|unauthorized|credentials/i.test(combined);
		const status: AntigravityStatus = {
			installed: true,
			connected: false,
			executablePath,
			detail: needsLogin
				? "Antigravity CLI found, but not signed in. Run `agy login` in your terminal."
				: "Antigravity CLI found, but no models were returned. Try `agy login`.",
		};
		cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
		return status;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const needsLogin = /not signed in|login|authenticate|unauthorized|credentials/i.test(message);
		const status: AntigravityStatus = {
			installed: true,
			connected: false,
			executablePath,
			detail: needsLogin
				? "Antigravity CLI found, but not signed in. Run `agy login` in your terminal."
				: `Failed to query Antigravity CLI: ${message}`,
		};
		cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
		return status;
	}
}

export async function listAntigravityModels(customPath?: string): Promise<string[]> {
	const executablePath = await findAntigravityBinary({ customPath });
	if (!executablePath) {
		throw new Error("Antigravity CLI (`agy`) not found. Install `agy` or set its path.");
	}

	if (cachedModels && cachedModels.key === executablePath && Date.now() < cachedModels.expiresAt) {
		return cachedModels.value.map((m) => m.id);
	}

	try {
		const env = buildAntigravitySpawnEnv(executablePath);
		const { stdout } = await execFileAsync(executablePath, ["models"], {
			env: env as NodeJS.ProcessEnv,
			timeout: 18_000,
			maxBuffer: 2 * 1024 * 1024,
		});
		const parsed = parseAntigravityModelsOutput(stdout ?? "");
		if (parsed.length > 0) {
			cachedModels = {
				key: executablePath,
				value: parsed,
				expiresAt: Date.now() + 60_000,
			};
			return parsed.map((m) => m.id);
		}
	} catch {
		// Fall through to curated fallback list if `agy models` timed out transiently.
	}
	return DEFAULT_FALLBACK_MODELS.map((m) => m.id);
}

export interface ParsedAntigravityEvent {
	kind: "init" | "text" | "thinking" | "tool_start" | "tool_end" | "result" | "error" | "ignore";
	conversationId?: string;
	delta?: string;
	toolName?: string;
	toolArgs?: unknown;
	toolOk?: boolean;
	toolSummary?: string;
	response?: string;
	status?: string;
	error?: string;
	stepIndex?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Parses one NDJSON line emitted by `agy -p --output-format stream-json`.
 */
export function parseAntigravityStreamLine(line: string): ParsedAntigravityEvent | null {
	const trimmed = line.trim();
	if (!trimmed || !trimmed.startsWith("{")) return null;

	let parsed: Record<string, unknown>;
	try {
		const raw = JSON.parse(trimmed);
		const rec = asRecord(raw);
		if (!rec) return null;
		parsed = rec;
	} catch {
		return null;
	}

	const eventType = asString(parsed.event);
	const topConversationId = asString(parsed.conversation_id);

	if (eventType === "init") {
		return { kind: "init", conversationId: topConversationId };
	}

	if (eventType === "result") {
		const res = asRecord(parsed.result);
		const status = asString(res?.status);
		const response = asString(res?.response) ?? "";
		const conversationId = asString(res?.conversation_id) ?? topConversationId;
		if (status && status.toUpperCase() !== "SUCCESS") {
			return {
				kind: "error",
				conversationId,
				status,
				error: asString(res?.error) ?? (response || `Antigravity exited with status ${status}`),
			};
		}
		return {
			kind: "result",
			conversationId,
			status: status ?? "SUCCESS",
			response,
		};
	}

	if (eventType === "error") {
		const errObj = asRecord(parsed.error);
		return {
			kind: "error",
			conversationId: topConversationId,
			error:
				asString(parsed.error) ??
				asString(errObj?.message) ??
				asString(parsed.message) ??
				"Antigravity CLI error",
		};
	}

	if (eventType === "step_update") {
		const step = asRecord(parsed.step_update);
		if (!step) return { kind: "ignore" };
		const conversationId = asString(step.conversation_id) ?? topConversationId;
		const stepType = (asString(step.step_type) ?? "").toLowerCase();
		const state = (asString(step.state) ?? "").toUpperCase();
		const stepIndex = typeof step.step_index === "number" ? step.step_index : undefined;

		const thinkingDelta =
			asString(step.thinking_delta) ?? asString(step.thought_delta) ?? asString(step.thinking);
		if (thinkingDelta) {
			return { kind: "thinking", conversationId, delta: thinkingDelta, stepIndex };
		}

		const textDelta = asString(step.text_delta) ?? asString(step.response_delta);
		if (textDelta) {
			return { kind: "text", conversationId, delta: textDelta, stepIndex };
		}

		if (
			stepType &&
			stepType !== "user_input" &&
			stepType !== "agent_response" &&
			stepType !== "planner_response"
		) {
			const toolName =
				asString(step.tool_name) ??
				asString(step.command_name) ??
				asString(step.name) ??
				stepType.replace(/^tool_/, "");
			const summary =
				asString(step.summary) ??
				asString(step.command) ??
				asString(step.path) ??
				asString(step.output_summary);

			if (state === "RUNNING" || state === "PENDING" || state === "STARTED") {
				return {
					kind: "tool_start",
					conversationId,
					toolName,
					toolArgs: step.arguments ?? step.args ?? (summary ? { summary } : {}),
					stepIndex,
				};
			}
			if (state === "DONE" || state === "COMPLETED" || state === "ERROR" || state === "FAILED") {
				return {
					kind: "tool_end",
					conversationId,
					toolName,
					toolOk: state !== "ERROR" && state !== "FAILED",
					toolSummary: summary ?? (state === "ERROR" || state === "FAILED" ? "Failed" : "Done"),
					stepIndex,
				};
			}
		}

		return { kind: "ignore", conversationId, stepIndex };
	}

	return { kind: "ignore", conversationId: topConversationId };
}

function normalizeEffort(effort: string | undefined): string | undefined {
	if (!effort) return undefined;
	const lower = effort.trim().toLowerCase();
	if (lower === "minimal") return "low";
	return AGY_SUPPORTED_EFFORTS.has(lower) ? lower : undefined;
}

/**
 * Executes a single Antigravity CLI turn in non-interactive `stream-json` mode.
 */
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/i;

/**
 * Resolves `--model` and `--effort` flags for `agy` without triggering
 * `--model <id>-<tier> conflicts with --effort=<tier>` errors.
 */
export function resolveAntigravityModelAndEffort(
	model?: string,
	reasoningEffort?: string,
): { model?: string; effort?: string } {
	const trimmedModel = model?.trim() || "";
	const effort = normalizeEffort(reasoningEffort);
	if (trimmedModel) {
		const m = EFFORT_SUFFIX_RE.exec(trimmedModel);
		if (m) {
			return {
				model: effort ? `${m[1]}-${effort}` : trimmedModel,
				effort: undefined,
			};
		}
		return { model: trimmedModel, effort };
	}
	return { model: undefined, effort };
}

export async function runAntigravityTurn(
	options: RunAntigravityTurnOptions,
): Promise<RunAntigravityTurnResult> {
	const executablePath = await findAntigravityBinary({ customPath: options.executablePath });
	if (!executablePath) {
		const msg = options.executablePath?.trim()
			? `Antigravity CLI not found at "${options.executablePath.trim()}".`
			: "Antigravity CLI (`agy`) not found. Install `agy` and run `agy login`, or set its path in Settings → AI.";
		options.sink?.error?.(msg);
		return { ok: false, text: "", conversationId: null, exitCode: null, error: msg };
	}

	const args: string[] = ["--output-format", "stream-json"];
	if (options.dangerouslySkipPermissions !== false) {
		args.push("--dangerously-skip-permissions");
	}
	if (options.disableSlashCommands) {
		args.push("--disable-slash-commands");
	}
	const resolved = resolveAntigravityModelAndEffort(options.model, options.reasoningEffort);
	if (resolved.model) {
		args.push("--model", resolved.model);
	}
	if (resolved.effort) {
		args.push("--effort", resolved.effort);
	}
	if (options.conversationId?.trim()) {
		args.push("--conversation", options.conversationId.trim());
	}
	for (const dir of options.addDirs ?? []) {
		if (dir.trim()) {
			args.push("--add-dir", dir.trim());
		}
	}
	args.push("-p", options.prompt);

	const env = buildAntigravitySpawnEnv(executablePath);

	return new Promise<RunAntigravityTurnResult>((resolve) => {
		const child = spawn(executablePath, args, {
			cwd: options.cwd ?? process.cwd(),
			env: env as NodeJS.ProcessEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdoutBuffer = "";
		let stderrBuffer = "";
		let accumulatedText = "";
		let finalResultText = "";
		let conversationId: string | null = options.conversationId ?? null;
		let reportedError: string | null = null;
		let settled = false;
		const startedToolSteps = new Set<number>();
		const finishedToolSteps = new Set<number>();

		const finish = (result: RunAntigravityTurnResult) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (options.signal) {
				options.signal.removeEventListener("abort", onAbort);
			}
			resolve(result);
		};

		const onAbort = () => {
			try {
				child.kill("SIGTERM");
				setTimeout(() => {
					try {
						if (!child.killed) child.kill("SIGKILL");
					} catch {
						// ignore
					}
				}, 1200).unref();
			} catch {
				// ignore
			}
			const msg = "Cancelled by user";
			options.sink?.error?.(msg);
			finish({
				ok: false,
				text: accumulatedText || finalResultText,
				conversationId,
				exitCode: null,
				error: msg,
			});
		};

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
				return;
			}
			options.signal.addEventListener("abort", onAbort, { once: true });
		}

		const timer =
			options.timeoutMs && options.timeoutMs > 0
				? setTimeout(() => {
						try {
							child.kill("SIGTERM");
						} catch {
							// ignore
						}
						const msg = `Antigravity CLI timed out after ${Math.round(options.timeoutMs! / 1000)}s`;
						options.sink?.error?.(msg);
						finish({
							ok: false,
							text: accumulatedText || finalResultText,
							conversationId,
							exitCode: null,
							error: msg,
						});
					}, options.timeoutMs)
				: null;

		const handleLine = (line: string) => {
			const evt = parseAntigravityStreamLine(line);
			if (!evt) return;
			if (evt.conversationId) {
				conversationId = evt.conversationId;
			}
			switch (evt.kind) {
				case "text":
					if (evt.delta) {
						accumulatedText += evt.delta;
						options.sink?.text?.(evt.delta);
					}
					break;
				case "thinking":
					if (evt.delta) {
						options.sink?.thinking?.(evt.delta);
					}
					break;
				case "tool_start":
					if (evt.toolName) {
						if (evt.stepIndex !== undefined) {
							if (startedToolSteps.has(evt.stepIndex)) break;
							startedToolSteps.add(evt.stepIndex);
						}
						options.sink?.toolStart?.(evt.toolName, evt.toolArgs ?? {});
					}
					break;
				case "tool_end":
					if (evt.toolName) {
						if (evt.stepIndex !== undefined) {
							if (finishedToolSteps.has(evt.stepIndex)) break;
							if (!startedToolSteps.has(evt.stepIndex)) {
								startedToolSteps.add(evt.stepIndex);
								options.sink?.toolStart?.(evt.toolName, {});
							}
							finishedToolSteps.add(evt.stepIndex);
						}
						options.sink?.toolEnd?.(evt.toolName, evt.toolOk ?? true, evt.toolSummary);
					}
					break;
				case "result":
					if (evt.response) {
						finalResultText = evt.response;
					}
					break;
				case "error":
					if (evt.error) {
						reportedError = evt.error;
					}
					break;
				default:
					break;
			}
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdoutBuffer += chunk;
			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				handleLine(line);
			}
		});

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderrBuffer = (stderrBuffer + chunk).slice(-8000);
		});

		child.on("error", (err) => {
			const msg = `Failed to spawn Antigravity CLI: ${err.message}`;
			options.sink?.error?.(msg);
			finish({
				ok: false,
				text: accumulatedText || finalResultText,
				conversationId,
				exitCode: null,
				error: msg,
			});
		});

		child.on("close", (code) => {
			if (stdoutBuffer.trim()) {
				handleLine(stdoutBuffer);
			}
			const text = (accumulatedText || finalResultText).trim();
			if (!accumulatedText && finalResultText) {
				options.sink?.text?.(finalResultText);
			}
			if (reportedError) {
				options.sink?.error?.(reportedError);
				finish({
					ok: false,
					text,
					conversationId,
					exitCode: code,
					error: reportedError,
				});
				return;
			}
			if (code !== 0) {
				const detail = stderrBuffer.trim() || `Antigravity CLI exited with code ${code}`;
				options.sink?.error?.(detail);
				finish({
					ok: false,
					text,
					conversationId,
					exitCode: code,
					error: detail,
				});
				return;
			}
			finish({
				ok: true,
				text,
				conversationId,
				exitCode: code,
			});
		});
	});
}

/**
 * Single-shot text completion through `agy -p` with no tool side effects.
 * Used for background tasks like subtitle proofreading, translation, smart
 * timeline markers, and chat compaction when `antigravity-cli` is selected.
 */
export async function runAntigravityTextCompletion(args: {
	systemPrompt: string;
	userPrompt: string;
	model?: string;
	executablePath?: string;
	reasoningEffort?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<string> {
	const combinedPrompt = [
		"SYSTEM INSTRUCTIONS (follow strictly, do not invoke any filesystem or shell tools — reply with text only):",
		args.systemPrompt,
		"",
		"USER INPUT:",
		args.userPrompt,
	].join("\n\n");

	const res = await runAntigravityTurn({
		prompt: combinedPrompt,
		model: args.model,
		executablePath: args.executablePath,
		reasoningEffort: args.reasoningEffort,
		disableSlashCommands: true,
		timeoutMs: args.timeoutMs ?? 120_000,
		signal: args.signal,
	});
	if (!res.ok) {
		throw new Error(res.error || "Antigravity text completion failed");
	}
	return res.text;
}
