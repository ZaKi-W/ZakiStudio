import type { MatteProgressPhase } from "../../src/native/contracts";

/**
 * Wire contract between the main process and a matte helper process.
 *
 * Both engines (the macOS Swift helper and the Windows Rust/ONNX helper) are
 * separate executables driven over stdio, and this module is the ONE definition of
 * that conversation — request shape, event shapes, and the line parser. A second
 * copy on the native side is unavoidable (different languages), but a second copy
 * on the TypeScript side is not, and that is where a drift would be invisible: the
 * helper would keep emitting a field the parser silently dropped.
 *
 * Shape follows the existing `openscreen-macos-cursor-helper` convention: the
 * request is a single JSON argument, events are JSON lines on stdout, stdin carries
 * control messages.
 */

/** Request, passed as `argv[1]` as a single JSON string. */
export interface MatteHelperRequest {
	/** Absolute path of the camera file. Read-only. */
	inputPath: string;
	/** Absolute path to write to. The helper must not write anywhere else. */
	outputPath: string;
	/** Target long edge in pixels; the helper scales to it, preserving aspect ratio. */
	longEdgePx: number;
	/**
	 * Longest GOP the helper may emit, in frames. Short GOP + no B-frames is what
	 * keeps the preview's two `<video>` elements from drifting apart on a seek — see
	 * `matte/spec.ts`.
	 */
	maxGopFrames: number;
	/**
	 * Engine version the caller used to derive the cache key.
	 *
	 * The version is part of the cache key, so a silent divergence between this
	 * constant and the helper's own would keep serving mattes produced by an engine
	 * that no longer exists. The helper refuses to run on a mismatch.
	 */
	expectedEngineVersion: string;
}

export type MatteHelperEvent =
	| { type: "ready"; engine: string; version: string }
	| { type: "progress"; phase: MatteProgressPhase; processedFrames: number; totalFrames: number }
	| { type: "done"; frames: number; width: number; height: number }
	| { type: "cancelled" }
	| { type: "error"; message: string };

/** Control message written to the helper's stdin. */
export interface MatteHelperControlMessage {
	type: "cancel";
}

/**
 * Parses one stdout line into an event, or null when the line carries none.
 *
 * Returns null rather than throwing for three cases that all occur in practice:
 * an empty line, a line the helper wrote for its own diagnostics, and a partially
 * written line at a chunk boundary. A parser that throws on any of them would turn
 * a harmless diagnostic `print()` into a failed generation.
 */
export function parseMatteHelperEvent(line: string): MatteHelperEvent | null {
	const trimmed = line.trim();
	if (trimmed.length === 0) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;

	const candidate = parsed as Record<string, unknown>;
	switch (candidate.type) {
		case "ready":
			return typeof candidate.engine === "string" && typeof candidate.version === "string"
				? { type: "ready", engine: candidate.engine, version: candidate.version }
				: null;
		case "progress": {
			const phase = candidate.phase;
			if (phase !== "preparing" && phase !== "processing" && phase !== "finalizing") {
				return null;
			}
			const processedFrames = toCount(candidate.processedFrames);
			const totalFrames = toCount(candidate.totalFrames);
			if (processedFrames === null || totalFrames === null) return null;
			return { type: "progress", phase, processedFrames, totalFrames };
		}
		case "done": {
			const frames = toCount(candidate.frames);
			const width = toCount(candidate.width);
			const height = toCount(candidate.height);
			if (frames === null || width === null || height === null) return null;
			return { type: "done", frames, width, height };
		}
		case "cancelled":
			return { type: "cancelled" };
		case "error":
			return typeof candidate.message === "string"
				? { type: "error", message: candidate.message }
				: { type: "error", message: "Matte helper reported an unspecified error." };
		default:
			return null;
	}
}

function toCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Incremental line splitter for a helper's stdout.
 *
 * Chunks arrive at arbitrary boundaries, so a line can be split across two of
 * them. Mirrors the `lineBuffer` idiom `macNativeCursorRecordingSession` already
 * uses for the cursor helper.
 */
export function createMatteHelperLineReader(): {
	push: (chunk: string) => string[];
} {
	let buffer = "";
	return {
		push(chunk: string): string[] {
			buffer += chunk;
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			return lines.filter((line) => line.trim().length > 0);
		},
	};
}
