import { spawn } from "node:child_process";
import { Writable } from "node:stream";
import { APPLE_VISION_ENGINE_VERSION, findVisionMatteHelperPath } from "./appleVision";
import {
	createMatteHelperLineReader,
	type MatteHelperRequest,
	parseMatteHelperEvent,
} from "./helperProtocol";
import { MATTE_DEFAULT_LONG_EDGE_PX, MATTE_MAX_GOP_FRAMES } from "./spec";

const MAX_BACKLOG_BYTES = 16 * 1024 * 1024;
const END_IDLE_TIMEOUT_MS = 30_000;

export interface LiveMatte {
	append(chunk: Buffer): void;
	/** Returns the confirmed frame count, or zero if the result must be discarded. */
	end(): Promise<number>;
	cancel(): void;
}

/**
 * Best-effort sidecar. Keep the original camera bytes in order on fd 3 and
 * reserve stdin for the helper's control channel. Never pause the recorder to
 * let Vision catch up: if the queue fills, abandon the entire derived file.
 */
export function startLiveMatte(outputPath: string): LiveMatte | null {
	const helper = findVisionMatteHelperPath();
	if (!helper) return null;

	const request: MatteHelperRequest = {
		inputPath: "pipe:3",
		outputPath,
		longEdgePx: MATTE_DEFAULT_LONG_EDGE_PX,
		maxGopFrames: MATTE_MAX_GOP_FRAMES,
		expectedEngineVersion: APPLE_VISION_ENGINE_VERSION,
	};
	let child;
	try {
		child = spawn(helper, [JSON.stringify(request)], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
	} catch {
		return null;
	}
	const input = child.stdio[3];
	let ended = false;
	let failed = false;
	let closed = false;
	let frames = 0;
	let timeout: NodeJS.Timeout | undefined;

	const cancel = () => {
		if (closed || failed) return;
		failed = true;
		clearTimeout(timeout);
		input?.destroy();
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already gone. Our caller will discard the partial file.
			}
		}
	};

	child.on("error", cancel);
	child.stdin.on("error", cancel);
	child.stdout.on("error", cancel);
	child.stderr.on("error", cancel);
	child.stderr.resume();
	if (!(input instanceof Writable)) {
		cancel();
		return null;
	}
	input.on("error", cancel);
	input.on("close", () => {
		if (!ended || !input.writableFinished) cancel();
	});
	child.on("exit", () => {
		if (!ended) cancel();
	});
	const result = new Promise<number>((resolve) => {
		child.once("close", (code) => {
			closed = true;
			clearTimeout(timeout);
			resolve(!failed && ended && input.writableFinished && code === 0 ? frames : 0);
		});
	});

	const reader = createMatteHelperLineReader();
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		for (const line of reader.push(chunk)) {
			const event = parseMatteHelperEvent(line);
			if (event?.type === "progress") timeout?.refresh();
			if (event?.type === "cancelled" || event?.type === "error") cancel();
			if (event?.type === "done") {
				if (!ended || !Number.isSafeInteger(event.frames) || event.frames <= 0) cancel();
				frames = event.frames;
			}
		}
	});

	return {
		append(chunk) {
			if (failed || closed) return;
			if (ended || !input.writable || input.writableLength + chunk.length > MAX_BACKLOG_BYTES) {
				cancel();
				return;
			}
			try {
				input.write(chunk);
			} catch {
				cancel();
			}
		},
		end() {
			if (!ended && !failed && !closed) {
				ended = true;
				timeout = setTimeout(cancel, END_IDLE_TIMEOUT_MS);
				timeout.unref();
				try {
					input.end();
				} catch {
					cancel();
				}
			}
			return result;
		},
		cancel,
	};
}
