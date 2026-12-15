import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type {
	MatteCancelResult,
	MatteCapabilities,
	MatteGenerateResult,
	MatteModelStatus,
	MatteProbeResult,
	MatteProgressEvent,
} from "../../../src/native/contracts";
import { buildMatteCacheKey, type MatteCacheKey } from "../../matte/cacheKey";
import {
	isMatteGenerationCancelled,
	type MatteEngine,
	type MatteEngineProgress,
	MatteGenerationCancelledError,
} from "../../matte/engine";
import { defaultEngineFor } from "../../matte/engines";
import { liveMattes } from "../../matte/liveMattes";
import {
	isPathInsideMatteCache,
	matteCacheDir,
	matteFilePath,
	mattePartialPath,
} from "../../matte/paths";
import { MATTE_DEFAULT_LONG_EDGE_PX } from "../../matte/spec";
import { computeFingerprint, type MediaFingerprint } from "../../media/mediaLinksRegistry";

export interface MatteServiceOptions {
	/** Absolute userData directory. Injected so the service is testable without Electron. */
	userDataDir: string;
	platform: NodeJS.Platform;
	/** Injected for tests; defaults to the platform engine table. */
	resolveEngine?: (platform: NodeJS.Platform) => MatteEngine | null;
	/** Injected for tests; defaults to the shared media fingerprint. */
	fingerprint?: (filePath: string) => Promise<MediaFingerprint>;
}

export type MatteProgressSink = (event: MatteProgressEvent) => void;

/**
 * One in-flight generation, shared by every caller that derived the same cache key.
 *
 * `result` is a deferred built in the constructor rather than a field assigned
 * afterwards, because a second caller can observe this job the instant it is
 * registered — before the leader's own `runJob` call has produced a promise to hand
 * out. That is what makes "join the running job" safe without a cast or an optional
 * that is never actually undefined.
 */
class MatteJob {
	readonly jobId = randomUUID();
	readonly controller = new AbortController();
	readonly sinks = new Set<MatteProgressSink>();
	readonly result: Promise<MatteGenerateResult>;

	private settleResult!: (value: MatteGenerateResult) => void;
	private settleError!: (error: unknown) => void;

	constructor(
		readonly key: MatteCacheKey,
		readonly longEdgePx: number,
	) {
		this.result = new Promise<MatteGenerateResult>((resolve, reject) => {
			this.settleResult = resolve;
			this.settleError = reject;
		});
		// A joiner that walks away must not turn the leader's failure into an unhandled
		// rejection; the leader still awaits `result` and reports the error itself.
		this.result.catch(() => undefined);
	}

	resolve(value: MatteGenerateResult): void {
		this.settleResult(value);
	}

	reject(error: unknown): void {
		this.settleError(error);
	}

	emit(progress: MatteEngineProgress): void {
		const event = toProgressEvent(this.jobId, progress);
		for (const sink of this.sinks) {
			try {
				sink(event);
			} catch {
				// A sink that throws must not take the generation down with it.
			}
		}
	}
}

/**
 * Owns everything about a matte that is NOT inference: cache keys, the on-disk
 * cache, job identity, progress fan-out, cancellation, and the atomic
 * partial → final rename.
 *
 * Inference itself lives behind {@link MatteEngine}, one implementation per
 * platform. Keeping the split here is what lets both engines share a single
 * definition of "is this matte still valid", which is the part that silently
 * produces wrong pixels when it is duplicated.
 */
export class MatteService {
	private readonly options: MatteServiceOptions;
	private readonly jobs = new Map<string, MatteJob>();
	/** One in-flight job per cache key — a second request joins the first. */
	private readonly jobsByKey = new Map<MatteCacheKey, MatteJob>();

	constructor(options: MatteServiceOptions) {
		this.options = options;
	}

	private engine(): MatteEngine | null {
		const resolve = this.options.resolveEngine ?? defaultEngineFor;
		return resolve(this.options.platform);
	}

	private fingerprintOf(filePath: string): Promise<MediaFingerprint> {
		return (this.options.fingerprint ?? computeFingerprint)(filePath);
	}

	async capabilities(): Promise<MatteCapabilities> {
		const engine = this.engine();
		if (!engine) {
			return {
				engine: null,
				available: false,
				reason: `Portrait matting is not available on ${this.options.platform}.`,
				modelReady: false,
			};
		}
		const availability = await engine.availability();
		return {
			engine: engine.id,
			available: availability.available,
			...(availability.reason ? { reason: availability.reason } : {}),
			modelReady: availability.modelReady,
		};
	}

	/**
	 * Cache lookup. Deliberately never starts a generation: the UI calls this when a
	 * pane opens, and a "probe" that can take minutes is not a probe.
	 *
	 * Returns a null key when this host has no engine — there is nothing to derive a
	 * key from, and inventing one would make a later engine change look like a cache
	 * hit.
	 */
	async probe(sourcePath: string, longEdgePx?: number): Promise<MatteProbeResult> {
		const engine = this.engine();
		if (!engine) {
			return { matteKey: null, mattePath: null, cached: false };
		}
		const key = await this.keyFor(engine, sourcePath, longEdgePx ?? MATTE_DEFAULT_LONG_EDGE_PX);
		const path = matteFilePath(this.options.userDataDir, key);
		const usable = await isUsableFile(path);
		return { matteKey: key, mattePath: usable ? path : null, cached: usable };
	}

	async generate(
		sourcePath: string,
		longEdgePx: number | undefined,
		onProgress: MatteProgressSink,
	): Promise<MatteGenerateResult> {
		const engine = this.engine();
		if (!engine) {
			throw new Error(`Portrait matting is not available on ${this.options.platform}.`);
		}
		const availability = await engine.availability();
		if (!availability.available) {
			throw new Error(availability.reason ?? "Portrait matting engine is unavailable.");
		}

		const resolvedLongEdge = longEdgePx ?? MATTE_DEFAULT_LONG_EDGE_PX;
		const key = await this.keyFor(engine, sourcePath, resolvedLongEdge);
		const finalPath = matteFilePath(this.options.userDataDir, key);

		// A cache hit needs no job at all, so `jobId` is null — the UI must not show a
		// progress bar for a lookup that returned instantly.
		if (await isUsableFile(finalPath)) {
			return { jobId: null, matteKey: key, mattePath: finalPath, cached: true, engine: engine.id };
		}

		// Everything from here to the registration is SYNCHRONOUS, and that is the whole
		// point: two callers that derived the same key cannot both get past this check,
		// because there is no await for the second one to slip through. Without it, two
		// helpers would race on the same `.partial` file.
		const running = this.jobsByKey.get(key);
		if (running) {
			running.sinks.add(onProgress);
			return running.result;
		}

		const job = new MatteJob(key, resolvedLongEdge);
		job.sinks.add(onProgress);
		this.jobs.set(job.jobId, job);
		this.jobsByKey.set(key, job);

		try {
			const result = await this.runJob(engine, sourcePath, job, finalPath);
			job.resolve(result);
			return result;
		} catch (error) {
			job.reject(error);
			throw error;
		} finally {
			this.jobs.delete(job.jobId);
			if (this.jobsByKey.get(key) === job) {
				this.jobsByKey.delete(key);
			}
		}
	}

	cancel(jobId: string): MatteCancelResult {
		const job = this.jobs.get(jobId);
		if (!job) {
			return { cancelled: false };
		}
		job.controller.abort();
		return { cancelled: true };
	}

	async ensureModel(): Promise<MatteModelStatus> {
		const engine = this.engine();
		if (!engine) {
			return { ready: false };
		}
		if (!engine.ensureModel) {
			// Engines that ship with the OS have nothing to download.
			return { ready: true };
		}
		await engine.ensureModel();
		const availability = await engine.availability();
		return { ready: availability.modelReady };
	}

	private async runJob(
		engine: MatteEngine,
		sourcePath: string,
		job: MatteJob,
		finalPath: string,
	): Promise<MatteGenerateResult> {
		const partialPath = mattePartialPath(this.options.userDataDir, job.key);
		try {
			await fs.mkdir(matteCacheDir(this.options.userDataDir), { recursive: true });
			// A `.partial` left by a crashed run must not be mistaken for progress, and the
			// engine may refuse to truncate an existing file.
			await this.rmCacheFile(partialPath);

			const signal = job.controller.signal;
			const precomputed =
				engine.id === "apple-vision" &&
				job.longEdgePx === MATTE_DEFAULT_LONG_EDGE_PX &&
				(await liveMattes.claim(sourcePath, job.key, partialPath, signal, () => {
					job.emit({ phase: "preparing", processedFrames: 0, totalFrames: 0 });
				}));
			if (!precomputed && !signal.aborted) {
				await engine.generate({
					sourcePath,
					outputPath: partialPath,
					longEdgePx: job.longEdgePx,
					signal: job.controller.signal,
					onProgress: (progress) => job.emit(progress),
				});
			}

			if (job.controller.signal.aborted) {
				throw new MatteGenerationCancelledError();
			}
			// Rename only after the file is known good: an empty or missing `.partial` means
			// the helper exited 0 without producing anything, and publishing that would turn
			// a transient failure into a permanently "cached" broken matte.
			if (!(await isUsableFile(partialPath))) {
				throw new Error("Matte engine reported success but produced no usable file.");
			}
			await fs.rename(partialPath, finalPath);
			return {
				jobId: job.jobId,
				matteKey: job.key,
				mattePath: finalPath,
				cached: false,
				engine: engine.id,
			};
		} catch (error) {
			await this.rmCacheFile(partialPath);
			if (job.controller.signal.aborted && !isMatteGenerationCancelled(error)) {
				throw new MatteGenerationCancelledError();
			}
			throw error;
		}
	}

	private async keyFor(
		engine: MatteEngine,
		sourcePath: string,
		longEdgePx: number,
	): Promise<MatteCacheKey> {
		const fingerprint = await this.fingerprintOf(sourcePath);
		return buildMatteCacheKey({
			fingerprint,
			engine: engine.id,
			engineVersion: engine.version,
			longEdgePx,
		});
	}

	/**
	 * Deletes a file inside the matte cache, and nothing else.
	 *
	 * Every path handed here was derived from a validated key, so the guard is
	 * redundant by construction — which is exactly why it is cheap to keep. A delete
	 * that is wrong once is wrong permanently.
	 */
	private async rmCacheFile(filePath: string): Promise<void> {
		if (!isPathInsideMatteCache(this.options.userDataDir, filePath)) return;
		try {
			await fs.rm(filePath, { force: true });
		} catch {
			// Nothing to remove.
		}
	}
}

function toProgressEvent(jobId: string, progress: MatteEngineProgress): MatteProgressEvent {
	const { processedFrames, totalFrames } = progress;
	const percent =
		totalFrames > 0 ? Math.min(100, Math.max(0, (processedFrames / totalFrames) * 100)) : 0;
	return {
		jobId,
		phase: progress.phase,
		processedFrames,
		totalFrames,
		percent,
	};
}

/**
 * A file counts as usable only when it exists AND has content.
 *
 * Existence alone is not enough: an interrupted write, or a helper that created the
 * output and died, leaves a zero-byte file that every later cache check would treat
 * as a hit and composite as a fully transparent frame.
 */
async function isUsableFile(filePath: string): Promise<boolean> {
	try {
		const stat = await fs.stat(filePath);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}
