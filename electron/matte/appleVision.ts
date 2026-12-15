import { accessSync, constants as fsConstants } from "node:fs";
import path from "node:path";
import type { MatteEngine, MatteEngineAvailability, MatteGenerateRequest } from "./engine";
import { runMatteHelper } from "./helperProcess";
import { MATTE_MAX_GOP_FRAMES } from "./spec";

export const VISION_MATTE_HELPER_NAME = "openscreen-vision-matte-helper";

/**
 * Identifies the exact Vision configuration this engine runs.
 *
 * Part of the cache key, so it MUST change whenever the produced alpha would
 * change. Bump the trailing revision when the helper's request configuration
 * changes (quality level, output pixel format, scaling filter) — NOT when the
 * helper merely gains logging or a faster loop, which would throw away every
 * cached matte in the field for nothing.
 */
export const APPLE_VISION_ENGINE_VERSION = "vision-person-segmentation/accurate/2-p4";

/**
 * Candidate locations for the helper binary, most specific first.
 *
 * Same shape as `macNativeCursorRecordingSession`'s list — env override, then the
 * arch-tagged `electron/native/bin` directory in the checkout, then the same
 * directory under `resourcesPath` — so the helper is found identically in dev, in a
 * `--dir` staging build and in a packaged app. A second resolution strategy is how
 * one helper ends up working in dev and silently missing in the installer.
 *
 * The extra first candidate is the cargo output, which is what a developer has after
 * `cargo build` but before running the vendoring script.
 */
function helperCandidates(): string[] {
	const envPath = process.env.OPENSCREEN_VISION_MATTE_HELPER_EXE?.trim();
	const appRoot = process.env.APP_ROOT ? path.resolve(process.env.APP_ROOT) : process.cwd();
	const archTag = process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
	const resourceRoot =
		typeof process.resourcesPath === "string"
			? process.resourcesPath
			: path.join(appRoot, "resources");

	return [
		envPath,
		path.join(appRoot, "crates", "target", "release", VISION_MATTE_HELPER_NAME),
		path.join(appRoot, "crates", "target", "debug", VISION_MATTE_HELPER_NAME),
		path.join(appRoot, "electron", "native", "bin", archTag, VISION_MATTE_HELPER_NAME),
		path.join(resourceRoot, "electron", "native", "bin", archTag, VISION_MATTE_HELPER_NAME),
	].filter((candidate): candidate is string => Boolean(candidate));
}

export function findVisionMatteHelperPath(): string | null {
	for (const candidate of helperCandidates()) {
		try {
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Try the next configured location.
		}
	}
	return null;
}

/**
 * macOS engine: `VNGeneratePersonSegmentationRequest` at `accurate` quality, run by
 * the Rust helper with system-selected compute devices.
 *
 * Nothing to download — Vision ships with the OS — so `modelReady` is always true
 * and there is no `ensureModel`.
 */
export const appleVisionEngine: MatteEngine = {
	id: "apple-vision",
	version: APPLE_VISION_ENGINE_VERSION,

	async availability(): Promise<MatteEngineAvailability> {
		const helperPath = findVisionMatteHelperPath();
		if (!helperPath) {
			return {
				available: false,
				reason:
					"The macOS Vision matte helper was not found. Rebuild it with `npm run build:native:compositor:mac`.",
				modelReady: true,
			};
		}
		return { available: true, modelReady: true };
	},

	async generate(request: MatteGenerateRequest): Promise<void> {
		const helperPath = findVisionMatteHelperPath();
		if (!helperPath) {
			throw new Error(
				"The macOS Vision matte helper was not found. Rebuild it with `npm run build:native:compositor:mac`.",
			);
		}
		await runMatteHelper({
			helperPath,
			request: {
				inputPath: request.sourcePath,
				outputPath: request.outputPath,
				longEdgePx: request.longEdgePx,
				maxGopFrames: MATTE_MAX_GOP_FRAMES,
				expectedEngineVersion: APPLE_VISION_ENGINE_VERSION,
			},
			onProgress: request.onProgress,
			signal: request.signal,
		});
	},
};
