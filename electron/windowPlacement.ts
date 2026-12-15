// Pure window-placement math for the recording overlays.
//
// Kept free of `electron` imports so it can be unit-tested directly: the modules
// that own the actual BrowserWindows (`windows.ts`) import `screen` at module
// scope, which would drag the whole Electron runtime into a test.

export interface WorkArea {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export type CameraOverlayMode = "pip" | "camera-only";

/** Corner self-view that accompanies a screen recording. */
export const CAMERA_OVERLAY_PIP_WIDTH = 292;
export const CAMERA_OVERLAY_PIP_HEIGHT = 228;
export const CAMERA_OVERLAY_PIP_MARGIN = 24;

/**
 * The 口播 stage: 16:9 to match the sensor's native shape, and large enough to
 * frame a talking head rather than act as a thumbnail.
 */
export const CAMERA_ONLY_OVERLAY_WIDTH = 640;
export const CAMERA_ONLY_OVERLAY_HEIGHT = 360;
export const CAMERA_ONLY_OVERLAY_MIN_WIDTH = 320;
export const CAMERA_ONLY_OVERLAY_MIN_HEIGHT = 180;

/**
 * How far above dead-centre the stage opens. The HUD is bottom-anchored, so a
 * perfectly centred preview would sit closer to the recording controls than to
 * the camera the speaker is looking at.
 */
export const CAMERA_ONLY_OVERLAY_LIFT = 48;

/** Notes window defaults, mirroring `createNotesWindow`. */
export const NOTES_WINDOW_WIDTH = 400;
export const NOTES_WINDOW_HEIGHT = 540;

export function clampRectToWorkArea(rect: Rect, workArea: WorkArea): Rect {
	// A window larger than the work area cannot fit at all. Pinning its top-left
	// inside is still better than the naive `workArea.x + workArea.width -
	// rect.width` upper bound, which goes negative and would push the whole
	// window (and anything the user has to grab) off-screen.
	const maxX = Math.max(workArea.x, workArea.x + workArea.width - rect.width);
	const maxY = Math.max(workArea.y, workArea.y + workArea.height - rect.height);
	return {
		x: Math.min(Math.max(workArea.x, rect.x), maxX),
		y: Math.min(Math.max(workArea.y, rect.y), maxY),
		width: rect.width,
		height: rect.height,
	};
}

/** Where the preview opens before the user has moved it. */
export function defaultCameraOverlayBounds(mode: CameraOverlayMode, workArea: WorkArea): Rect {
	if (mode === "camera-only") {
		// Shrink to the display rather than overflow it, but never below the
		// minimum the stage can be resized to.
		const width = Math.max(
			CAMERA_ONLY_OVERLAY_MIN_WIDTH,
			Math.min(CAMERA_ONLY_OVERLAY_WIDTH, workArea.width),
		);
		const height = Math.max(
			CAMERA_ONLY_OVERLAY_MIN_HEIGHT,
			Math.min(CAMERA_ONLY_OVERLAY_HEIGHT, workArea.height),
		);
		return clampRectToWorkArea(
			{
				x: workArea.x + Math.round((workArea.width - width) / 2),
				y: workArea.y + Math.round((workArea.height - height) / 2) - CAMERA_ONLY_OVERLAY_LIFT,
				width,
				height,
			},
			workArea,
		);
	}

	return {
		x: workArea.x + workArea.width - CAMERA_OVERLAY_PIP_WIDTH - CAMERA_OVERLAY_PIP_MARGIN,
		y: workArea.y + workArea.height - CAMERA_OVERLAY_PIP_HEIGHT - CAMERA_OVERLAY_PIP_MARGIN,
		width: CAMERA_OVERLAY_PIP_WIDTH,
		height: CAMERA_OVERLAY_PIP_HEIGHT,
	};
}

/**
 * Fold a remembered position (and, for the resizable stage, a remembered size)
 * over the default bounds. A partial or malformed record falls back to the
 * default rather than opening off-screen.
 */
export function resolveCameraOverlayBounds(
	mode: CameraOverlayMode,
	workArea: WorkArea,
	saved: Partial<Rect> | null | undefined,
): Rect {
	const fallback = defaultCameraOverlayBounds(mode, workArea);
	if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) {
		return fallback;
	}

	// The PiP is a fixed-size thumbnail and only ever persists a position; the
	// camera-only stage is resizable, so its size is honoured too.
	const width =
		mode === "camera-only" && Number.isFinite(saved.width) && (saved.width ?? 0) > 0
			? Math.max(CAMERA_ONLY_OVERLAY_MIN_WIDTH, Math.round(saved.width ?? fallback.width))
			: fallback.width;
	const height =
		mode === "camera-only" && Number.isFinite(saved.height) && (saved.height ?? 0) > 0
			? Math.max(CAMERA_ONLY_OVERLAY_MIN_HEIGHT, Math.round(saved.height ?? fallback.height))
			: fallback.height;

	return clampRectToWorkArea(
		{
			x: Math.round(saved.x ?? fallback.x),
			y: Math.round(saved.y ?? fallback.y),
			width,
			height,
		},
		workArea,
	);
}

/**
 * Teleprompter placement for a camera-only take: top-centre of the primary
 * display's work area, as close to the physical camera as the OS allows, so the
 * speaker's eyes stay near the lens instead of drifting down the screen.
 *
 * `workArea.y` already sits below the menu bar, so "top of the work area" is the
 * highest position that is not covered by it.
 */
export function notesWindowBoundsForCameraOnly(
	workArea: WorkArea,
	size: { width: number; height: number } = {
		width: NOTES_WINDOW_WIDTH,
		height: NOTES_WINDOW_HEIGHT,
	},
): Rect {
	return clampRectToWorkArea(
		{
			x: workArea.x + Math.round((workArea.width - size.width) / 2),
			y: workArea.y,
			width: size.width,
			height: size.height,
		},
		workArea,
	);
}
