// A camera-only (口播) take has no cursor telemetry at all, so cursor-driven focus is inert
// there: the renderer falls back to the region's fixed focus point, and the draggable focus
// box in the preview bows out — leaving a zoom the user cannot re-point. Resolution happens
// at READ time (here) rather than by rewriting stored regions, so a project that is later
// re-exported or reopened with the same recording mode keeps its authored `focusMode`
// untouched, and nothing has to be migrated.

import type { AxcutZoomRegion } from "../schema";

export type EffectiveZoomFocusMode = "manual" | "auto";

export interface ZoomFocusModeContext {
	/** `settings.recordingMode === "camera-only"` — no cursor to follow. */
	cameraOnly: boolean;
	/** The global Auto-Focus toggle from the timeline toolbar. */
	autoFocusAll: boolean;
}

export function effectiveZoomFocusMode(
	region: Pick<AxcutZoomRegion, "focusMode">,
	{ cameraOnly, autoFocusAll }: ZoomFocusModeContext,
): EffectiveZoomFocusMode {
	// Camera-only wins over BOTH inputs: the global toggle is deliberately not even rendered in
	// that mode (a camera take has no cursor), so honouring it here would lock every zoom into a
	// mode whose only escape hatch is a button that does not exist.
	if (cameraOnly) return "manual";
	if (autoFocusAll) return "auto";
	return region.focusMode ?? "manual";
}
