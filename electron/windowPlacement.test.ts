import { describe, expect, it } from "vitest";
import {
	CAMERA_ONLY_OVERLAY_HEIGHT,
	CAMERA_ONLY_OVERLAY_LIFT,
	CAMERA_ONLY_OVERLAY_MIN_HEIGHT,
	CAMERA_ONLY_OVERLAY_MIN_WIDTH,
	CAMERA_ONLY_OVERLAY_WIDTH,
	CAMERA_OVERLAY_PIP_HEIGHT,
	CAMERA_OVERLAY_PIP_MARGIN,
	CAMERA_OVERLAY_PIP_WIDTH,
	clampRectToWorkArea,
	defaultCameraOverlayBounds,
	NOTES_WINDOW_HEIGHT,
	NOTES_WINDOW_WIDTH,
	notesWindowBoundsForCameraOnly,
	resolveCameraOverlayBounds,
	type WorkArea,
} from "./windowPlacement";

// A primary display with a menu bar: the work area starts below it, which is
// what "top of the screen" means for window placement.
const WORK_AREA: WorkArea = { x: 0, y: 25, width: 1920, height: 1055 };

describe("clampRectToWorkArea", () => {
	it("leaves an in-bounds rect alone", () => {
		const rect = { x: 100, y: 100, width: 300, height: 200 };
		expect(clampRectToWorkArea(rect, WORK_AREA)).toEqual(rect);
	});

	it("pulls a rect back inside on every edge", () => {
		expect(clampRectToWorkArea({ x: -500, y: -500, width: 300, height: 200 }, WORK_AREA)).toEqual({
			x: 0,
			y: 25,
			width: 300,
			height: 200,
		});
		expect(clampRectToWorkArea({ x: 5000, y: 5000, width: 300, height: 200 }, WORK_AREA)).toEqual({
			x: 1920 - 300,
			y: 25 + 1055 - 200,
			width: 300,
			height: 200,
		});
	});
});

describe("defaultCameraOverlayBounds", () => {
	it("parks the PiP in the bottom-right corner with its margin", () => {
		expect(defaultCameraOverlayBounds("pip", WORK_AREA)).toEqual({
			x: 1920 - CAMERA_OVERLAY_PIP_WIDTH - CAMERA_OVERLAY_PIP_MARGIN,
			y: 25 + 1055 - CAMERA_OVERLAY_PIP_HEIGHT - CAMERA_OVERLAY_PIP_MARGIN,
			width: CAMERA_OVERLAY_PIP_WIDTH,
			height: CAMERA_OVERLAY_PIP_HEIGHT,
		});
	});

	it("centres the camera-only stage horizontally", () => {
		const bounds = defaultCameraOverlayBounds("camera-only", WORK_AREA);
		expect(bounds.width).toBe(CAMERA_ONLY_OVERLAY_WIDTH);
		expect(bounds.height).toBe(CAMERA_ONLY_OVERLAY_HEIGHT);
		expect(bounds.x).toBe(Math.round((1920 - CAMERA_ONLY_OVERLAY_WIDTH) / 2));
	});

	it("lifts the camera-only stage above dead-centre, away from the HUD", () => {
		const bounds = defaultCameraOverlayBounds("camera-only", WORK_AREA);
		const deadCentreY =
			WORK_AREA.y + Math.round((WORK_AREA.height - CAMERA_ONLY_OVERLAY_HEIGHT) / 2);
		expect(bounds.y).toBe(deadCentreY - CAMERA_ONLY_OVERLAY_LIFT);
	});

	it("shrinks the stage to fit a small display instead of overflowing it", () => {
		const small: WorkArea = { x: 0, y: 0, width: 500, height: 400 };
		const bounds = defaultCameraOverlayBounds("camera-only", small);
		expect(bounds.x).toBeGreaterThanOrEqual(small.x);
		expect(bounds.y).toBeGreaterThanOrEqual(small.y);
		expect(bounds.width).toBeLessThanOrEqual(small.width);
		expect(bounds.height).toBeLessThanOrEqual(small.height);
		// Never below the size the stage can be resized to.
		expect(bounds.width).toBeGreaterThanOrEqual(CAMERA_ONLY_OVERLAY_MIN_WIDTH);
		expect(bounds.height).toBeGreaterThanOrEqual(CAMERA_ONLY_OVERLAY_MIN_HEIGHT);
	});

	it("pins the top-left inside when the window cannot fit at all", () => {
		const tiny: WorkArea = { x: 0, y: 25, width: 200, height: 100 };
		const bounds = clampRectToWorkArea({ x: 50, y: 50, width: 640, height: 360 }, tiny);
		expect(bounds.x).toBe(tiny.x);
		expect(bounds.y).toBe(tiny.y);
	});
});

describe("resolveCameraOverlayBounds", () => {
	it("falls back to the default when nothing was remembered", () => {
		expect(resolveCameraOverlayBounds("camera-only", WORK_AREA, null)).toEqual(
			defaultCameraOverlayBounds("camera-only", WORK_AREA),
		);
		expect(resolveCameraOverlayBounds("pip", WORK_AREA, undefined)).toEqual(
			defaultCameraOverlayBounds("pip", WORK_AREA),
		);
	});

	it("ignores a malformed record instead of opening off-screen", () => {
		expect(resolveCameraOverlayBounds("camera-only", WORK_AREA, { x: Number.NaN, y: 10 })).toEqual(
			defaultCameraOverlayBounds("camera-only", WORK_AREA),
		);
	});

	it("honours a remembered position and size for the resizable stage", () => {
		expect(
			resolveCameraOverlayBounds("camera-only", WORK_AREA, {
				x: 120,
				y: 80,
				width: 800,
				height: 450,
			}),
		).toEqual({ x: 120, y: 80, width: 800, height: 450 });
	});

	it("never shrinks the stage below its minimum size", () => {
		expect(
			resolveCameraOverlayBounds("camera-only", WORK_AREA, {
				x: 10,
				y: 100,
				width: 10,
				height: 10,
			}),
		).toEqual({
			x: 10,
			y: 100,
			width: CAMERA_ONLY_OVERLAY_MIN_WIDTH,
			height: CAMERA_ONLY_OVERLAY_MIN_HEIGHT,
		});
	});

	it("keeps the PiP at its fixed size even if a size was persisted", () => {
		const bounds = resolveCameraOverlayBounds("pip", WORK_AREA, {
			x: 10,
			y: 10,
			width: 900,
			height: 900,
		});
		expect(bounds.width).toBe(CAMERA_OVERLAY_PIP_WIDTH);
		expect(bounds.height).toBe(CAMERA_OVERLAY_PIP_HEIGHT);
	});

	it("clamps a remembered position that is no longer on screen", () => {
		const bounds = resolveCameraOverlayBounds("camera-only", WORK_AREA, {
			x: 99999,
			y: 99999,
			width: CAMERA_ONLY_OVERLAY_WIDTH,
			height: CAMERA_ONLY_OVERLAY_HEIGHT,
		});
		expect(bounds.x).toBe(WORK_AREA.x + WORK_AREA.width - CAMERA_ONLY_OVERLAY_WIDTH);
		expect(bounds.y).toBe(WORK_AREA.y + WORK_AREA.height - CAMERA_ONLY_OVERLAY_HEIGHT);
	});
});

describe("notesWindowBoundsForCameraOnly", () => {
	it("puts the teleprompter top-centre of the work area", () => {
		expect(notesWindowBoundsForCameraOnly(WORK_AREA)).toEqual({
			x: Math.round((1920 - NOTES_WINDOW_WIDTH) / 2),
			// The work area already starts below the menu bar, so this is the
			// highest position that is not covered by it.
			y: WORK_AREA.y,
			width: NOTES_WINDOW_WIDTH,
			height: NOTES_WINDOW_HEIGHT,
		});
	});

	it("centres on a secondary display whose origin is not 0,0", () => {
		const secondary: WorkArea = { x: 1920, y: 25, width: 2560, height: 1415 };
		expect(notesWindowBoundsForCameraOnly(secondary).x).toBe(
			1920 + Math.round((2560 - NOTES_WINDOW_WIDTH) / 2),
		);
	});

	it("respects a caller-supplied size", () => {
		expect(notesWindowBoundsForCameraOnly(WORK_AREA, { width: 600, height: 400 })).toEqual({
			x: Math.round((1920 - 600) / 2),
			y: WORK_AREA.y,
			width: 600,
			height: 400,
		});
	});

	it("keeps the top edge visible when the window is taller than the work area", () => {
		const short: WorkArea = { x: 0, y: 25, width: 800, height: 300 };
		const bounds = notesWindowBoundsForCameraOnly(short, { width: 400, height: 540 });
		// The window cannot fit, so the top — the part the speaker reads — stays
		// on screen instead of being pushed up behind the menu bar.
		expect(bounds.y).toBe(short.y);
		expect(bounds.height).toBe(540);
	});
});
