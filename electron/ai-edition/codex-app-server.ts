// Minimal JSON-RPC 2.0 client for OpenAI's official `codex app-server` over stdio.
//
// Drives the user's locally installed and authenticated `codex` CLI (e.g. via
// `codex login` with a ChatGPT subscription) without bundling any OAuth client
// IDs or first-party headers.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import readline from "node:readline";
import { buildCodexSpawnEnv, findCodexBinary } from "./codex-discovery";

export interface CodexDynamicToolSpec {
	type: "function";
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface CodexDynamicToolCallParams {
	threadId: string;
	turnId: string;
	callId: string;
	namespace: string | null;
	tool: string;
	arguments: unknown;
}

export type CodexDynamicToolOutputItem =
	| { type: "inputText"; text: string }
	| { type: "inputImage"; imageUrl: string }
	| { type: "inputAudio"; audioUrl: string };

export interface CodexDynamicToolCallResponse {
	contentItems: CodexDynamicToolOutputItem[];
	success: boolean;
}

export interface CodexAccountStatus {
	available: boolean;
	connected: boolean;
	executablePath: string | null;
	accountType: "chatgpt" | "apiKey" | "amazonBedrock" | null;
	email: string | null;
	planType: string | null;
	detail: string;
	error?: string;
}

export interface CodexServerRequest {
	id: number | string;
	method: string;
	params?: unknown;
}

export interface CodexServerNotification {
	method: string;
	params?: unknown;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export type ServerRequestHandler = (request: CodexServerRequest) => Promise<unknown> | unknown;
export type ServerNotificationHandler = (notification: CodexServerNotification) => void;

export interface CodexAppServerClientOptions {
	executablePath: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	requestTimeoutMs?: number;
	onServerRequest?: ServerRequestHandler;
	onNotification?: ServerNotificationHandler;
}

const TURN_TIMEOUT_MS = 180_000;
interface CodexTurn {
	status: string;
	error?: { message?: string } | null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const STATUS_CACHE_TTL_MS = 15_000;

export class CodexAppServerClient {
	private readonly proc: ChildProcessWithoutNullStreams;
	private readonly rl: readline.Interface;
	private readonly pending = new Map<number | string, PendingRequest>();
	private readonly stderrChunks: string[] = [];
	private readonly requestTimeoutMs: number;
	private onServerRequest?: ServerRequestHandler;
	private onNotification?: ServerNotificationHandler;
	private activeTurn?: { resolve: (turn: CodexTurn) => void; reject: (error: Error) => void };
	private nextId = 1;
	private closed = false;

	constructor(options: CodexAppServerClientOptions) {
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.onServerRequest = options.onServerRequest;
		this.onNotification = options.onNotification;

		const env = options.env ?? buildCodexSpawnEnv(options.executablePath);
		this.proc = spawn(options.executablePath, ["app-server"], {
			cwd: options.cwd,
			env: env as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		this.proc.stdin.on("error", (error) => this.rejectAllPending(error));
		this.proc.stderr.setEncoding("utf8");
		this.proc.stderr.on("data", (chunk: string) => {
			this.stderrChunks.push(chunk);
			if (this.stderrChunks.length > 40) this.stderrChunks.shift();
		});

		this.rl = readline.createInterface({ input: this.proc.stdout });
		this.rl.on("line", (line) => {
			this.handleLine(line);
		});

		this.proc.on("error", (err) => {
			this.rejectAllPending(new Error(`codex app-server spawn error: ${err.message}`));
		});

		this.proc.on("exit", (code, signal) => {
			this.closed = true;
			const stderrTail = this.stderrChunks.join("").trim().slice(-400);
			const suffix = stderrTail ? ` (${stderrTail})` : "";
			this.rejectAllPending(
				new Error(
					`codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
				),
			);
		});
	}

	setHandlers(handlers: {
		onServerRequest?: ServerRequestHandler;
		onNotification?: ServerNotificationHandler;
	}): void {
		if (handlers.onServerRequest !== undefined) this.onServerRequest = handlers.onServerRequest;
		if (handlers.onNotification !== undefined) this.onNotification = handlers.onNotification;
	}

	private rejectAllPending(error: Error): void {
		this.activeTurn?.reject(error);
		for (const [id, entry] of this.pending.entries()) {
			clearTimeout(entry.timer);
			entry.reject(error);
			this.pending.delete(id);
		}
	}

	private handleLine(rawLine: string): void {
		const trimmed = rawLine.trim();
		if (!trimmed) return;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			// Ignore non-JSON log lines if any ever leak onto stdout.
			return;
		}

		const hasId = parsed.id !== undefined && parsed.id !== null;
		const hasMethod = typeof parsed.method === "string";

		// 1. Response to one of our outgoing requests.
		if (hasId && !hasMethod) {
			const id = parsed.id as number | string;
			const entry = this.pending.get(id);
			if (!entry) return;
			this.pending.delete(id);
			clearTimeout(entry.timer);
			if (parsed.error && typeof parsed.error === "object") {
				const errObj = parsed.error as { message?: string; code?: number };
				entry.reject(new Error(errObj.message || `JSON-RPC error ${errObj.code ?? "unknown"}`));
			} else {
				entry.resolve(parsed.result);
			}
			return;
		}

		// 2. Server-initiated request (e.g. `item/tool/call`, approval prompts).
		if (hasId && hasMethod) {
			const request: CodexServerRequest = {
				id: parsed.id as number | string,
				method: parsed.method as string,
				params: parsed.params,
			};
			void this.dispatchServerRequest(request);
			return;
		}

		// 3. Server notification (streaming deltas, turn/completed, errors).
		if (parsed.method === "error" && this.activeTurn) {
			const params = parsed.params as
				| { willRetry?: boolean; error?: { message?: string }; message?: string }
				| undefined;
			if (params?.willRetry === false) {
				this.activeTurn.reject(
					new Error(params.error?.message ?? params.message ?? "Codex turn failed."),
				);
			}
			return;
		}
		if (parsed.method === "turn/completed") {
			const turn = (parsed.params as { turn?: CodexTurn } | undefined)?.turn;
			if (turn?.status === "completed") this.activeTurn?.resolve(turn);
			else
				this.activeTurn?.reject(
					new Error(turn?.error?.message ?? `Codex turn ${turn?.status || "failed"}.`),
				);
			return;
		}
		if (hasMethod) {
			this.onNotification?.({
				method: parsed.method as string,
				params: parsed.params,
			});
		}
	}

	private async dispatchServerRequest(request: CodexServerRequest): Promise<void> {
		if (!this.onServerRequest) {
			this.writeJson({
				id: request.id,
				error: { code: -32601, message: `Unhandled server request: ${request.method}` },
			});
			return;
		}
		try {
			const result = await this.onServerRequest(request);
			this.writeJson({ id: request.id, result });
		} catch (error) {
			this.writeJson({
				id: request.id,
				error: {
					code: -32000,
					message: error instanceof Error ? error.message : String(error),
				},
			});
		}
	}

	private writeJson(payload: Record<string, unknown>): void {
		if (this.closed || this.proc.stdin.destroyed) return;
		this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	request<TResult = unknown>(
		method: string,
		params?: unknown,
		timeoutMs: number = this.requestTimeoutMs,
	): Promise<TResult> {
		if (this.closed) {
			return Promise.reject(new Error("codex app-server process is already closed"));
		}
		const id = this.nextId++;
		return new Promise<TResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`codex app-server request '${method}' timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => resolve(value as TResult),
				reject,
				timer,
			});
			const payload: Record<string, unknown> = { id, method };
			if (params !== undefined) payload.params = params;
			this.writeJson(payload);
		});
	}

	notify(method: string, params?: unknown): void {
		const payload: Record<string, unknown> = { method };
		if (params !== undefined) payload.params = params;
		this.writeJson(payload);
	}

	async initialize(): Promise<void> {
		await this.request(
			"initialize",
			{
				clientInfo: { name: "zakistudio", version: "1.0.0" },
				capabilities: {
					experimentalApi: true,
					requestAttestation: false,
				},
			},
			15_000,
		);
		this.notify("initialized");
	}

	async readAccount(): Promise<{
		account:
			| { type: "chatgpt"; email: string | null; planType: string }
			| { type: "apiKey" }
			| { type: "amazonBedrock" }
			| null;
		requiresOpenaiAuth: boolean;
	}> {
		return this.request("account/read", { refreshToken: false }, 10_000);
	}

	async listModels(): Promise<{
		data: Array<{
			id: string;
			model: string;
			displayName?: string;
			hidden?: boolean;
			isDefault?: boolean;
			inputModalities?: string[];
		}>;
		nextCursor: string | null;
	}> {
		return this.request("model/list", { limit: 100 }, 15_000);
	}

	async startThread(params: {
		model?: string | null;
		baseInstructions?: string | null;
		dynamicTools?: CodexDynamicToolSpec[];
		ephemeral?: boolean;
		approvalPolicy?: "never" | "untrusted" | "on-request";
		sandbox?: "read-only" | "workspace-write" | "danger-full-access";
		config?: Record<string, unknown> | null;
	}): Promise<{ thread: { id: string } }> {
		return this.request(
			"thread/start",
			{
				model: params.model || null,
				baseInstructions: params.baseInstructions ?? null,
				dynamicTools: params.dynamicTools ?? null,
				ephemeral: params.ephemeral ?? true,
				approvalPolicy: params.approvalPolicy ?? "never",
				sandbox: params.sandbox ?? "read-only",
				config: params.config ?? null,
			},
			20_000,
		);
	}

	async runTurn(params: {
		threadId: string;
		text: string;
		model?: string | null;
		effort?: string | null;
		signal?: AbortSignal;
	}): Promise<CodexTurn> {
		if (this.activeTurn) throw new Error("Codex turn already in progress.");
		const abortError = new Error("Codex text completion aborted.");
		if (params.signal?.aborted) throw abortError;
		const completed = new Promise<CodexTurn>((resolve, reject) => {
			this.activeTurn = { resolve, reject };
		});
		const onAbort = () => this.activeTurn?.reject(abortError);
		params.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			this.activeTurn?.reject(new Error(`Codex turn timed out after ${TURN_TIMEOUT_MS / 1000}s`));
		}, TURN_TIMEOUT_MS);
		try {
			const started = this.request(
				"turn/start",
				{
					threadId: params.threadId,
					input: [{ type: "text", text: params.text, text_elements: [] }],
					model: params.model || null,
					effort: params.effort && params.effort !== "none" ? params.effort : null,
				},
				20_000,
			);
			const [, turn] = await Promise.all([started, completed]);
			return turn;
		} finally {
			clearTimeout(timer);
			params.signal?.removeEventListener("abort", onAbort);
			this.activeTurn = undefined;
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.rl.close();
		try {
			this.proc.stdin.end();
		} catch {
			// Ignore already-closed stdin.
		}
		const exitPromise = new Promise<void>((resolve) => {
			if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
				resolve();
				return;
			}
			const timer = setTimeout(() => {
				try {
					this.proc.kill("SIGKILL");
				} catch {
					// Ignore kill errors on already-exited process.
				}
				resolve();
			}, 1_500);
			this.proc.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			try {
				this.proc.kill("SIGTERM");
			} catch {
				clearTimeout(timer);
				resolve();
			}
		});
		await exitPromise;
	}
}

let cachedStatus: { key: string; value: CodexAccountStatus; expiresAt: number } | null = null;

export function clearCodexStatusCache(): void {
	cachedStatus = null;
}

/**
 * Probes the local `codex` CLI binary and checks whether the user is signed in
 * (e.g. via `codex login` with ChatGPT). Cached briefly so opening Settings /
 * refreshing snapshots does not spawn a new process on every render.
 */
export async function probeCodexStatus(
	customPath?: string,
	options?: { bypassCache?: boolean },
): Promise<CodexAccountStatus> {
	const cacheKey = customPath?.trim() ?? "";
	if (!options?.bypassCache && cachedStatus && cachedStatus.key === cacheKey) {
		if (Date.now() < cachedStatus.expiresAt) {
			return cachedStatus.value;
		}
	}

	const executablePath = await findCodexBinary({ customPath });
	if (!executablePath) {
		const status: CodexAccountStatus = {
			available: false,
			connected: false,
			executablePath: null,
			accountType: null,
			email: null,
			planType: null,
			detail: customPath?.trim()
				? `Codex CLI not found at ${customPath.trim()}`
				: "Codex CLI not found. Install @openai/codex and run `codex login`.",
		};
		cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
		return status;
	}

	const client = new CodexAppServerClient({ executablePath });
	try {
		await client.initialize();
		const accountResp = await client.readAccount();
		const acct = accountResp.account;
		if (!acct) {
			const status: CodexAccountStatus = {
				available: true,
				connected: false,
				executablePath,
				accountType: null,
				email: null,
				planType: null,
				detail: "Codex CLI found, but not signed in. Run `codex login` in your terminal.",
			};
			cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
			return status;
		}

		const email = acct.type === "chatgpt" ? acct.email : null;
		const planType = acct.type === "chatgpt" ? acct.planType : null;
		const detail =
			acct.type === "chatgpt"
				? ["ChatGPT", planType, email].filter(Boolean).join(" · ")
				: acct.type === "apiKey"
					? "Codex API key"
					: acct.type;

		const status: CodexAccountStatus = {
			available: true,
			connected: true,
			executablePath,
			accountType: acct.type,
			email,
			planType,
			detail,
		};
		cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
		return status;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const status: CodexAccountStatus = {
			available: true,
			connected: false,
			executablePath,
			accountType: null,
			email: null,
			planType: null,
			detail: `Failed to query codex app-server: ${message}`,
			error: message,
		};
		cachedStatus = { key: cacheKey, value: status, expiresAt: Date.now() + 3_000 };
		return status;
	} finally {
		await client.close();
	}
}

export async function listCodexModels(customPath?: string): Promise<string[]> {
	const executablePath = await findCodexBinary({ customPath });
	if (!executablePath) {
		throw new Error("Codex CLI not found. Install @openai/codex or set its path.");
	}
	const client = new CodexAppServerClient({ executablePath });
	try {
		await client.initialize();
		const resp = await client.listModels();
		const visible = (resp.data ?? []).filter((m) => !m.hidden);
		visible.sort((a, b) => {
			if (a.isDefault && !b.isDefault) return -1;
			if (!a.isDefault && b.isDefault) return 1;
			return (a.model || a.id).localeCompare(b.model || b.id);
		});
		return visible.map((m) => m.model || m.id).filter(Boolean);
	} finally {
		await client.close();
	}
}
