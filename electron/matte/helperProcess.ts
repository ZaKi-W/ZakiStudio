import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { MatteProgressPhase } from "../../src/native/contracts";
import { MatteGenerationCancelledError } from "./engine";
import {
	createMatteHelperLineReader,
	type MatteHelperRequest,
	parseMatteHelperEvent,
} from "./helperProtocol";

/** How long a cancelled helper gets to unwind before it is killed outright. */
const CANCEL_GRACE_MS = 5_000;

/** Bound on retained stderr, so a chatty helper cannot grow the main process heap. */
const MAX_STDERR_CHARS = 16_000;

type MatteHelperChild = ChildProcessByStdio<Writable, Readable, Readable>;

export interface RunMatteHelperOptions {
	helperPath: string;
	request: MatteHelperRequest;
	onProgress: (progress: {
		phase: MatteProgressPhase;
		processedFrames: number;
		totalFrames: number;
	}) => void;
	signal: AbortSignal;
}

/**
 * Runs a matte helper process to completion.
 *
 * Shared by every engine: the engines differ in WHICH binary they resolve, not in
 * how that binary is driven. Keeping the driving here is what makes "cancel really
 * stops the process" and "success means the file was actually finalised" true once
 * instead of once per engine.
 *
 * Resolves only when the helper emitted `done` AND exited 0 — a process that exits
 * cleanly without ever reporting `done` has not told us the file is complete, and
 * treating that as success would publish a truncated matte.
 */
export function runMatteHelper(options: RunMatteHelperOptions): Promise<void> {
	const { helperPath, request, onProgress, signal } = options;

	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(new MatteGenerationCancelledError());
			return;
		}

		let child: MatteHelperChild;
		try {
			child = spawn(helperPath, [JSON.stringify(request)], {
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		let settled = false;
		let sawDone = false;
		let helperError: string | null = null;
		let stderr = "";
		let cancelTimer: NodeJS.Timeout | null = null;

		const finish = (error: Error | null) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			if (cancelTimer) clearTimeout(cancelTimer);
			if (error) reject(error);
			else resolve();
		};

		const onAbort = () => {
			if (settled) return;
			// Ask first, kill second. A helper that is mid-`finishWriting` can still exit
			// cleanly on a control message; SIGTERM mid-write is what leaves a half-written
			// container behind.
			try {
				child.stdin.write(`${JSON.stringify({ type: "cancel" })}\n`);
				child.stdin.end();
			} catch {
				// stdin already closed — the kill below is the fallback.
			}
			cancelTimer = setTimeout(() => {
				if (!settled && child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
				}
			}, CANCEL_GRACE_MS);
			// Do not keep the event loop alive just for the escalation timer.
			cancelTimer.unref?.();
		};
		signal.addEventListener("abort", onAbort, { once: true });

		const reader = createMatteHelperLineReader();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			for (const line of reader.push(chunk)) {
				const event = parseMatteHelperEvent(line);
				if (!event) continue;
				switch (event.type) {
					case "progress":
						onProgress({
							phase: event.phase,
							processedFrames: event.processedFrames,
							totalFrames: event.totalFrames,
						});
						break;
					case "done":
						sawDone = true;
						break;
					case "error":
						helperError = event.message;
						break;
					case "cancelled":
						helperError = null;
						break;
					default:
						break;
				}
			}
		});

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length >= MAX_STDERR_CHARS) return;
			stderr = `${stderr}${chunk}`.slice(0, MAX_STDERR_CHARS);
		});

		child.on("error", (error) => {
			finish(error instanceof Error ? error : new Error(String(error)));
		});

		child.on("close", (code, signalCode) => {
			if (signal.aborted) {
				finish(new MatteGenerationCancelledError());
				return;
			}
			if (helperError) {
				finish(new Error(helperError));
				return;
			}
			if (code !== 0) {
				const how = signalCode ? `signal ${signalCode}` : `exit code ${code}`;
				finish(new Error(`Matte helper failed (${how}).${stderr ? ` ${stderr.trim()}` : ""}`));
				return;
			}
			if (!sawDone) {
				// Exit 0 without a `done` event means the helper never confirmed the file was
				// finalised. Publishing it would turn a truncated matte into a permanent
				// cache hit.
				finish(new Error("Matte helper exited without reporting completion."));
				return;
			}
			finish(null);
		});
	});
}
