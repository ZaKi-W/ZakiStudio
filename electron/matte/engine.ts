import type { MatteEngineId } from "../../src/lib/ai-edition/portrait/config";
import type { MatteProgressPhase } from "../../src/native/contracts";

/**
 * The seam between the matte service and a platform engine.
 *
 * Both engines are out-of-process native helpers driven over stdio, and both are
 * reached through this one interface so the service (cache, keys, jobs, progress,
 * cancellation, atomic rename) is written once and neither engine can leak its own
 * idea of those into it.
 */

export type { MatteEngineId };

export interface MatteEngineProgress {
	phase: MatteProgressPhase;
	processedFrames: number;
	totalFrames: number;
}

export interface MatteEngineAvailability {
	available: boolean;
	/** Shown verbatim in the UI when unavailable. */
	reason?: string;
	/** False while a model still has to be downloaded. */
	modelReady: boolean;
}

export interface MatteGenerateRequest {
	/** Camera file to segment. Read-only; never modified. */
	sourcePath: string;
	/**
	 * Where to write the INCOMPLETE file. The engine must write here and nowhere
	 * else; the service renames it onto the cache path only after the engine
	 * reports success, so an interrupted run can never leave a truncated file that a
	 * later cache hit would composite.
	 */
	outputPath: string;
	/** Target long edge in pixels; the engine scales to it, preserving aspect ratio. */
	longEdgePx: number;
	onProgress: (progress: MatteEngineProgress) => void;
	/**
	 * Aborted on cancel. An engine that ignores this is a bug, not a fallback: the
	 * service deletes `outputPath` on any non-success exit, but a helper that keeps
	 * writing after we stop listening would still be holding the file when the next
	 * run starts on the same key.
	 */
	signal: AbortSignal;
}

export interface MatteEngine {
	readonly id: MatteEngineId;
	/**
	 * Identifies the exact model / request configuration.
	 *
	 * Part of the cache key, so it MUST change whenever the produced alpha would
	 * change — a new model revision, a different quality level, a change to temporal
	 * state handling. Getting this wrong ships a stale matte that looks correct.
	 */
	readonly version: string;
	availability(): Promise<MatteEngineAvailability>;
	/** Resolves only on success; rejects on failure or cancellation. */
	generate(request: MatteGenerateRequest): Promise<void>;
	/**
	 * Downloads whatever the engine needs to run. Absent on engines that ship
	 * everything with the OS (macOS Vision), which is why `availability()` reports
	 * `modelReady` separately from `available`.
	 */
	ensureModel?(onProgress?: (downloadedBytes: number, totalBytes?: number) => void): Promise<void>;
}

/** Thrown when a run was cancelled rather than failed. Distinguishes the two for the UI. */
export class MatteGenerationCancelledError extends Error {
	constructor() {
		super("Matte generation cancelled.");
		this.name = "MatteGenerationCancelledError";
	}
}

export function isMatteGenerationCancelled(error: unknown): boolean {
	return error instanceof MatteGenerationCancelledError;
}
