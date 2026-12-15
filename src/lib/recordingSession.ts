export interface ProjectMedia {
	screenVideoPath: string;
	webcamVideoPath?: string;
	/**
	 * Milliseconds to shift the webcam asset's playback position relative to
	 * the screen recording. Negative when the webcam started capturing before
	 * the screen recording's real start (e.g. the browser MediaRecorder for
	 * the webcam is started in the renderer before the native Windows helper
	 * process finishes spawning and confirms recording), so the editor skips
	 * that much extra leading footage instead of showing stale camera frames.
	 */
	webcamOffsetMs?: number;
	cursorCaptureMode?: CursorCaptureMode;
	/**
	 * How this session was captured. Omitted on every project recorded before
	 * camera-only mode existed, which {@link normalizeRecordingMode} reads as
	 * `"screen"` — so an absent field is never a migration problem.
	 */
	recordingMode?: RecordingMode;
}

/**
 * `"screen"` is the only mode that existed before camera-only, and
 * `"camera-only"` (口播 / talking-head) records the webcam as the main video
 * track with no screen capture and no cursor telemetry.
 */
export type RecordingMode = "screen" | "camera-only";

export type CursorCaptureMode = "editable-overlay" | "system";

export interface RecordingSession extends ProjectMedia {
	createdAt: number;
}

export interface RecordedVideoAssetInput {
	fileName: string;
	videoData: ArrayBuffer;
}

export interface StoreRecordedSessionInput {
	screen: RecordedVideoAssetInput;
	webcam?: RecordedVideoAssetInput;
	createdAt?: number;
	cursorCaptureMode?: CursorCaptureMode;
	/** See {@link ProjectMedia.recordingMode}. */
	recordingMode?: RecordingMode;
	/**
	 * Recording wall-clock duration (ms). The main process patches the WebM Duration
	 * header on streamed recordings (the renderer no longer holds the bytes). Browser
	 * MediaRecorder writes no/zero duration, which breaks the editor seek bar and
	 * timeline for anything that took the streaming path.
	 */
	durationMs?: number;
	/** See {@link ProjectMedia.webcamOffsetMs}. */
	webcamOffsetMs?: number;
}

export function normalizeCursorCaptureMode(value: unknown): CursorCaptureMode | undefined {
	return value === "editable-overlay" || value === "system" ? value : undefined;
}

/**
 * Whitelist-normalize a persisted mode. Anything unrecognised — including the
 * absent field on every pre-camera-only project — is `"screen"`, so an old or
 * hand-edited project can never be mistaken for a camera-only take.
 */
export function normalizeRecordingMode(value: unknown): RecordingMode {
	return value === "camera-only" ? "camera-only" : "screen";
}

/**
 * Whether a session's main track is a camera-only (口播) take. The single place
 * the editor and HUD branch on, so the default stays in one spot.
 */
export function isCameraOnlyMedia(
	media: Pick<ProjectMedia, "recordingMode"> | null | undefined,
): boolean {
	return normalizeRecordingMode(media?.recordingMode) === "camera-only";
}

function normalizePath(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}

	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

export function normalizeProjectMedia(candidate: unknown): ProjectMedia | null {
	if (!candidate || typeof candidate !== "object") {
		return null;
	}

	const raw = candidate as Partial<ProjectMedia>;
	const screenVideoPath = normalizePath(raw.screenVideoPath);

	if (!screenVideoPath) {
		return null;
	}

	const webcamVideoPath = normalizePath(raw.webcamVideoPath);
	const cursorCaptureMode = normalizeCursorCaptureMode(raw.cursorCaptureMode);
	const recordingMode = normalizeRecordingMode(raw.recordingMode);
	const webcamOffsetMs =
		typeof raw.webcamOffsetMs === "number" && Number.isFinite(raw.webcamOffsetMs)
			? raw.webcamOffsetMs
			: undefined;

	return {
		screenVideoPath,
		...(webcamVideoPath ? { webcamVideoPath } : {}),
		...(webcamOffsetMs !== undefined ? { webcamOffsetMs } : {}),
		...(cursorCaptureMode ? { cursorCaptureMode } : {}),
		// Only the non-default mode is written back. Persisting an explicit
		// `"screen"` would rewrite every pre-camera-only project on next save and
		// flag them all as having unsaved changes.
		...(recordingMode === "camera-only" ? { recordingMode } : {}),
	};
}

export function normalizeRecordingSession(candidate: unknown): RecordingSession | null {
	if (!candidate || typeof candidate !== "object") {
		return null;
	}

	const raw = candidate as Partial<RecordingSession>;
	const media = normalizeProjectMedia(raw);
	if (!media) {
		return null;
	}

	return {
		...media,
		createdAt:
			typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
				? raw.createdAt
				: Date.now(),
	};
}
