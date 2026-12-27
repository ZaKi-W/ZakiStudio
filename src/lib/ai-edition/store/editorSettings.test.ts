import { describe, expect, it } from "vitest";
import {
	DEFAULT_CROP_REGION,
	DEFAULT_CURSOR_SIZE,
	DEFAULT_WEBCAM_LAYOUT_PRESET,
	DEFAULT_WEBCAM_MASK_SHAPE,
} from "@/components/video-editor/types";
import type { AxcutDocument } from "../schema";
import { axcutSchemaVersion } from "../schema";
import {
	CURSOR_ANIMATION_SMOOTHING,
	cursorAnimationStyleForSmoothing,
	DEFAULT_EDITOR_SETTINGS,
	getEditorSettings,
	mergeEditorSettingsPatches,
	patchEditorSettings,
} from "./editorSettings";

const baseDoc: AxcutDocument = {
	schemaVersion: axcutSchemaVersion,
	project: {
		id: "p1",
		title: "Test",
		createdAt: "2026-06-25T10:00:00.000Z",
		updatedAt: "2026-06-25T10:00:00.000Z",
		primaryAssetId: "a1",
	},
	assets: [{ id: "a1", kind: "video", label: "clip", originalPath: "/x.mp4", cameraTrack: null }],
	timeline: {
		smartMarkers: [],
		clips: [],
		gaps: [],
		trimRanges: [],
		muteRanges: [],
		speedRanges: [],
		captionRanges: [],
	},
	annotations: [],
	zoomRanges: [],
	transcripts: [],
	transcript: null,
	legacyEditor: null,
};

describe("getEditorSettings", () => {
	it("returns the defaults when the document has no legacyEditor", () => {
		const snap = getEditorSettings(baseDoc);
		expect(snap.wallpaper).toBe(DEFAULT_EDITOR_SETTINGS.wallpaper);
		expect(snap.aspectRatio).toBe("native");
		expect(snap.borderRadius).toBe(0);
		expect(snap.padding).toBe(0);
		expect(snap.shadowIntensity).toBe(DEFAULT_EDITOR_SETTINGS.shadowIntensity);
		expect(snap.showBlur).toBe(false);
		expect(snap.motionBlurZoom).toBe(DEFAULT_EDITOR_SETTINGS.motionBlurZoom);
		expect(snap.motionBlurPan).toBe(DEFAULT_EDITOR_SETTINGS.motionBlurPan);
		expect(snap.webcamLayoutPreset).toBe(DEFAULT_WEBCAM_LAYOUT_PRESET);
		expect(snap.webcamMaskShape).toBe(DEFAULT_WEBCAM_MASK_SHAPE);
		expect(snap.cursor.size).toBe(DEFAULT_CURSOR_SIZE);
		expect(snap.screenAnimationStyle).toBe("focused");
	});

	it("returns the defaults when the document is null", () => {
		const snap = getEditorSettings(null);
		expect(snap).toEqual(DEFAULT_EDITOR_SETTINGS);
	});

	it("reads overrides from legacyEditor", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: {
				wallpaper: "linear-gradient(red, blue)",
				aspectRatio: "9:16",
				shadowIntensity: 0.5,
				showBlur: true,
				webcamLayoutPreset: "side-by-side",
				webcamMaskShape: "circle",
				cursorSize: 5,
				cursorSmoothing: 0.8,
				screenAnimationStyle: "smooth",
			},
		};
		const snap = getEditorSettings(doc);
		expect(snap.wallpaper).toBe("linear-gradient(red, blue)");
		expect(snap.aspectRatio).toBe("9:16");
		expect(snap.shadowIntensity).toBe(0.5);
		expect(snap.showBlur).toBe(true);
		expect(snap.webcamLayoutPreset).toBe("side-by-side");
		expect(snap.webcamMaskShape).toBe("circle");
		expect(snap.cursor.size).toBe(5);
		expect(snap.cursor.smoothing).toBe(0.8);
		expect(snap.screenAnimationStyle).toBe("smooth");
	});

	it("falls back to defaults for unknown or wrong-type values", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: { showBlur: "not-a-bool" as unknown as boolean },
		};
		const snap = getEditorSettings(doc);
		expect(snap.showBlur).toBe(false);
		expect(snap.screenAnimationStyle).toBe("focused");
	});

	it("uses the legacy screen blur for both motion channels in old projects", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: { motionBlurAmount: 0.63 },
		};
		const snap = getEditorSettings(doc);
		expect(snap.motionBlurAmount).toBe(0.63);
		expect(snap.motionBlurZoom).toBe(0.63);
		expect(snap.motionBlurPan).toBe(0.63);
	});

	it("reads independent screen motion blur channels when present", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: { motionBlurAmount: 0.4, motionBlurZoom: 0.8, motionBlurPan: 0.25 },
		};
		const snap = getEditorSettings(doc);
		expect(snap.motionBlurAmount).toBe(0.4);
		expect(snap.motionBlurZoom).toBe(0.8);
		expect(snap.motionBlurPan).toBe(0.25);
	});
});

describe("patchEditorSettings", () => {
	it("writes a single field and leaves others intact", () => {
		const next = patchEditorSettings(baseDoc, { showBlur: true });
		const snap = getEditorSettings(next);
		expect(snap.showBlur).toBe(true);
		expect(snap.shadowIntensity).toBe(DEFAULT_EDITOR_SETTINGS.shadowIntensity);
		expect(snap.cropRegion).toEqual(DEFAULT_CROP_REGION);
	});

	it("merges into an existing legacyEditor envelope", () => {
		const seed = patchEditorSettings(baseDoc, { showBlur: true });
		const next = patchEditorSettings(seed, { shadowIntensity: 0.7 });
		const snap = getEditorSettings(next);
		expect(snap.showBlur).toBe(true);
		expect(snap.shadowIntensity).toBe(0.7);
	});

	it("treats an explicitly undefined key as absent, not as a clear", () => {
		const seed = patchEditorSettings(baseDoc, { showBlur: true, shadowIntensity: 0.7 });
		const next = patchEditorSettings(seed, { showBlur: undefined, padding: 12 });
		const snap = getEditorSettings(next);
		expect(snap.showBlur).toBe(true);
		expect(snap.shadowIntensity).toBe(0.7);
		expect(snap.padding).toBe(12);
	});

	it("patches nested cursor settings without clobbering siblings", () => {
		const seed = patchEditorSettings(baseDoc, { cursor: { size: 4 } });
		const next = patchEditorSettings(seed, { cursor: { smoothing: 0.9 } });
		const snap = getEditorSettings(next);
		expect(snap.cursor.size).toBe(4);
		expect(snap.cursor.smoothing).toBe(0.9);
	});

	it("compacts transient patches while preserving cursor siblings", () => {
		const patch = mergeEditorSettingsPatches(
			{ shadowIntensity: 0.2, cursor: { size: 2, smoothing: 0.5 } },
			{ shadowIntensity: 0.8, cursor: { size: 3 } },
		);
		expect(patch).toEqual({
			shadowIntensity: 0.8,
			cursor: { size: 3, smoothing: 0.5 },
		});
	});

	it("round-trips the screen animation style", () => {
		const styles = ["rapid", "focused", "balanced", "smooth", "cinematic", "classic"] as const;
		for (const style of styles) {
			const next = patchEditorSettings(baseDoc, { screenAnimationStyle: style });
			expect(getEditorSettings(next).screenAnimationStyle).toBe(style);
		}
	});

	it("falls back to focused for an unknown persisted screen animation style", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: { screenAnimationStyle: "elastic" },
		};
		expect(getEditorSettings(doc).screenAnimationStyle).toBe("focused");
	});

	it("round-trips independent screen motion blur channels", () => {
		const next = patchEditorSettings(baseDoc, { motionBlurZoom: 0.72, motionBlurPan: 0.31 });
		const snap = getEditorSettings(next);
		expect(snap.motionBlurZoom).toBe(0.72);
		expect(snap.motionBlurPan).toBe(0.31);
	});

	it("does not mutate the source document", () => {
		const before = getEditorSettings(baseDoc);
		patchEditorSettings(baseDoc, { showBlur: true });
		const after = getEditorSettings(baseDoc);
		expect(after).toEqual(before);
	});

	it("round-trips webcamPosition through legacyEditor", () => {
		const dragged = patchEditorSettings(baseDoc, {
			webcamPosition: { cx: 0.32, cy: 0.71 },
		});
		const snap = getEditorSettings(dragged);
		expect(snap.webcamPosition).toEqual({ cx: 0.32, cy: 0.71 });
	});

	it("clamps out-of-range webcamPosition when reading", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: { webcamPosition: { cx: 1.7, cy: -0.4 } },
		};
		const snap = getEditorSettings(doc);
		expect(snap.webcamPosition).toEqual({ cx: 1, cy: 0 });
	});
});

describe("cursor animation style presets", () => {
	it("map the four cards onto the existing smoothing setting", () => {
		expect(CURSOR_ANIMATION_SMOOTHING.none).toBe(0);
		expect(CURSOR_ANIMATION_SMOOTHING.rapid).toBeLessThan(CURSOR_ANIMATION_SMOOTHING.medium);
		expect(CURSOR_ANIMATION_SMOOTHING.medium).toBeLessThan(CURSOR_ANIMATION_SMOOTHING.smooth);
	});

	it("select the nearest card for legacy numeric values", () => {
		expect(cursorAnimationStyleForSmoothing(0)).toBe("none");
		expect(cursorAnimationStyleForSmoothing(0.2)).toBe("rapid");
		expect(cursorAnimationStyleForSmoothing(0.4)).toBe("medium");
		expect(cursorAnimationStyleForSmoothing(0.7)).toBe("smooth");
	});
});

describe("camera-only (口播) framing defaults", () => {
	const cameraOnlyDoc = (legacy: Record<string, unknown> = {}): AxcutDocument => ({
		...baseDoc,
		legacyEditor: { recordingMode: "camera-only", ...legacy },
	});

	it("defaults to screen mode when the document says nothing", () => {
		expect(getEditorSettings(baseDoc).recordingMode).toBe("screen");
		expect(getEditorSettings(null).recordingMode).toBe("screen");
	});

	it("treats an unknown recordingMode as screen", () => {
		const doc: AxcutDocument = {
			...baseDoc,
			legacyEditor: { recordingMode: "webcam-ish" },
		};
		const snap = getEditorSettings(doc);
		expect(snap.recordingMode).toBe("screen");
		expect(snap.shadowIntensity).toBe(DEFAULT_EDITOR_SETTINGS.shadowIntensity);
	});

	it("drops the card framing for a camera-only project", () => {
		const snap = getEditorSettings(cameraOnlyDoc());
		expect(snap.recordingMode).toBe("camera-only");
		expect(snap.padding).toBe(0);
		expect(snap.borderRadius).toBe(0);
		expect(snap.shadowIntensity).toBe(0);
	});

	it("keeps persisted framing so a reopened 口播 edit looks unchanged", () => {
		const snap = getEditorSettings(
			cameraOnlyDoc({ padding: 40, borderRadius: 12, shadowIntensity: 0.5 }),
		);
		expect(snap.recordingMode).toBe("camera-only");
		expect(snap.padding).toBe(40);
		expect(snap.borderRadius).toBe(12);
		expect(snap.shadowIntensity).toBe(0.5);
	});

	it("survives an unrelated settings patch", () => {
		const patched = patchEditorSettings(cameraOnlyDoc(), { showBlur: true });
		expect(getEditorSettings(patched).recordingMode).toBe("camera-only");
		expect(getEditorSettings(patched).shadowIntensity).toBe(0);
	});

	it("leaves every non-framing key on the shared defaults", () => {
		const snap = getEditorSettings(cameraOnlyDoc());
		expect(snap.wallpaper).toBe(DEFAULT_EDITOR_SETTINGS.wallpaper);
		expect(snap.cursor).toEqual(DEFAULT_EDITOR_SETTINGS.cursor);
		expect(snap.autoFocusAll).toBe(DEFAULT_EDITOR_SETTINGS.autoFocusAll);
		expect(snap.webcamLayoutPreset).toBe(DEFAULT_WEBCAM_LAYOUT_PRESET);
	});
});

describe("portrait (人像抠图) settings", () => {
	const portraitDoc = (legacy: Record<string, unknown> = {}): AxcutDocument => ({
		...baseDoc,
		legacyEditor: legacy,
	});

	it("defaults to the feature being off", () => {
		const snap = getEditorSettings(baseDoc);
		expect(snap.portraitMode).toBe("none");
		expect(snap.portraitOutlineEnabled).toBe(false);
		expect(snap.portraitOutlineColor).toBe("#ffffff");
		expect(snap.portraitOutlineWidth).toBe(DEFAULT_EDITOR_SETTINGS.portraitOutlineWidth);
		expect(snap.portraitBlurStrength).toBe(DEFAULT_EDITOR_SETTINGS.portraitBlurStrength);
		expect(snap.portraitVirtualBackground).toBe(DEFAULT_EDITOR_SETTINGS.portraitVirtualBackground);
	});

	it("keeps masking enabled when a saved project uses a retired preset", () => {
		const snap = getEditorSettings(
			portraitDoc({
				portraitHeadMaskEnabled: true,
				portraitHeadMaskPreset: "cardboard-box",
				portraitHeadMaskScale: 1.8,
			}),
		);
		expect(snap.portraitHeadMaskEnabled).toBe(true);
		expect(snap.portraitHeadMaskPreset).toBe("dog");
		expect(snap.portraitHeadMaskScale).toBe(1.8);
	});

	it("reads a fully populated envelope", () => {
		const snap = getEditorSettings(
			portraitDoc({
				portraitMode: "virtual",
				portraitBlurStrength: 0.8,
				portraitVirtualBackground: "#123456",
				portraitOutlineEnabled: true,
				portraitOutlineColor: "#27E0C1",
				portraitOutlineWidth: 10,
			}),
		);
		expect(snap.portraitMode).toBe("virtual");
		expect(snap.portraitBlurStrength).toBe(0.8);
		expect(snap.portraitVirtualBackground).toBe("#123456");
		expect(snap.portraitOutlineEnabled).toBe(true);
		expect(snap.portraitOutlineColor).toBe("#27e0c1");
		expect(snap.portraitOutlineWidth).toBe(10);
	});

	it("normalises hostile values instead of handing them to a shader", () => {
		const snap = getEditorSettings(
			portraitDoc({
				portraitMode: "chroma-key",
				portraitBlurStrength: 42,
				portraitVirtualBackground: "   ",
				portraitOutlineColor: "rebeccapurple",
				portraitOutlineWidth: -5,
			}),
		);
		expect(snap.portraitMode).toBe("none");
		expect(snap.portraitBlurStrength).toBe(1);
		expect(snap.portraitVirtualBackground).toBe(DEFAULT_EDITOR_SETTINGS.portraitVirtualBackground);
		expect(snap.portraitOutlineColor).toBe("#ffffff");
		expect(snap.portraitOutlineWidth).toBe(0);
	});

	it("round-trips through patchEditorSettings", () => {
		const patched = patchEditorSettings(baseDoc, {
			portraitMode: "blur",
			portraitBlurStrength: 0.35,
			portraitOutlineEnabled: true,
			portraitOutlineColor: "#ff7a90",
			portraitOutlineWidth: 6,
		});
		const snap = getEditorSettings(patched);
		expect(snap.portraitMode).toBe("blur");
		expect(snap.portraitBlurStrength).toBe(0.35);
		expect(snap.portraitOutlineEnabled).toBe(true);
		expect(snap.portraitOutlineColor).toBe("#ff7a90");
		expect(snap.portraitOutlineWidth).toBe(6);
	});

	it("leaves untouched portrait keys alone when patching a sibling", () => {
		const seeded = patchEditorSettings(baseDoc, {
			portraitMode: "cutout",
			portraitOutlineWidth: 12,
		});
		const snap = getEditorSettings(patchEditorSettings(seeded, { showBlur: true }));
		expect(snap.portraitMode).toBe("cutout");
		expect(snap.portraitOutlineWidth).toBe(12);
		expect(snap.showBlur).toBe(true);
	});

	it("does not write undefined over a value the caller left alone", () => {
		const seeded = patchEditorSettings(baseDoc, { portraitMode: "virtual" });
		const snap = getEditorSettings(
			patchEditorSettings(seeded, { portraitMode: undefined, padding: 10 }),
		);
		expect(snap.portraitMode).toBe("virtual");
		expect(snap.padding).toBe(10);
	});

	it("merges portrait keys through a live slider gesture", () => {
		// `mergeEditorSettingsPatches` is what keeps a transient overlay compact across
		// an arbitrarily long drag; portrait keys ride it like every other scalar.
		const merged = mergeEditorSettingsPatches(
			{ portraitMode: "blur", portraitBlurStrength: 0.2 },
			{ portraitBlurStrength: 0.6, portraitOutlineEnabled: true },
		);
		expect(merged).toEqual({
			portraitMode: "blur",
			portraitBlurStrength: 0.6,
			portraitOutlineEnabled: true,
		});
	});

	it("keeps portrait defaults on a camera-only project", () => {
		// Camera-only frames the speaker instead of a screen; it must not silently
		// switch the portrait feature on (or off).
		const snap = getEditorSettings(portraitDoc({ recordingMode: "camera-only" }));
		expect(snap.portraitMode).toBe("none");
		expect(snap.portraitOutlineEnabled).toBe(false);
	});
});
