import { describe, expect, it } from "vitest";
import {
	compensateYawScale,
	eulerFromMatrix4x4,
	FACE_TRACK_VERSION,
	type FaceTrackData,
	OneEuroFilter,
	sampleFaceTrack,
	selectPrimaryFaceIndex,
	smoothFaceTrack,
} from "./faceTrack";
import {
	DEFAULT_HEAD_MASK_OFFSET_Y,
	DEFAULT_HEAD_MASK_PRESET,
	DEFAULT_HEAD_MASK_SCALE,
	HEAD_MASK_OFFSET_MAX,
	HEAD_MASK_OFFSET_MIN,
	HEAD_MASK_PRESETS,
	HEAD_MASK_SCALE_MAX,
	HEAD_MASK_SCALE_MIN,
	normalizeHeadMaskOffset,
	normalizeHeadMaskPreset,
	normalizeHeadMaskScale,
} from "./headMaskConfig";
import { computeHeadMaskRoi } from "./headMaskRenderer";

describe("headMaskConfig normalization", () => {
	it("offers the four animal masks and preserves their selections", () => {
		expect(HEAD_MASK_PRESETS).toEqual(["dog", "frog", "turtle", "shark"]);
		for (const preset of HEAD_MASK_PRESETS) {
			expect(normalizeHeadMaskPreset(preset)).toBe(preset);
		}
		expect(normalizeHeadMaskPreset("unknown")).toBe(DEFAULT_HEAD_MASK_PRESET);
	});

	it("clamps scale and offsets and falls back on invalid inputs", () => {
		expect(normalizeHeadMaskScale(10)).toBe(HEAD_MASK_SCALE_MAX);
		expect(normalizeHeadMaskScale(0.1)).toBe(HEAD_MASK_SCALE_MIN);
		expect(normalizeHeadMaskScale(Number.NaN)).toBe(DEFAULT_HEAD_MASK_SCALE);
		expect(normalizeHeadMaskOffset(2, DEFAULT_HEAD_MASK_OFFSET_Y)).toBe(HEAD_MASK_OFFSET_MAX);
		expect(normalizeHeadMaskOffset(-2, DEFAULT_HEAD_MASK_OFFSET_Y)).toBe(HEAD_MASK_OFFSET_MIN);
		expect(normalizeHeadMaskOffset(undefined, DEFAULT_HEAD_MASK_OFFSET_Y)).toBe(
			DEFAULT_HEAD_MASK_OFFSET_Y,
		);
	});
});

describe("OneEuroFilter", () => {
	it("dampens high-frequency jitter while tracking step changes", () => {
		const filter = new OneEuroFilter(1.2, 0.05);
		const jittered = [0.5, 0.52, 0.48, 0.51, 0.49, 0.5];
		const out = jittered.map((v, i) => filter.filter(v, i * 0.05));
		// Output variance should be strictly smaller than raw jitter variance.
		const rawMaxDiff = Math.max(...jittered.map((v) => Math.abs(v - 0.5)));
		const outMaxDiff = Math.max(...out.map((v) => Math.abs(v - 0.5)));
		expect(outMaxDiff).toBeLessThan(rawMaxDiff);
	});
});

describe("eulerFromMatrix4x4", () => {
	it("returns zero rotation for an identity matrix", () => {
		const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
		const euler = eulerFromMatrix4x4(identity);
		expect(euler.pitch).toBeCloseTo(0, 5);
		expect(euler.yaw).toBeCloseTo(0, 5);
		expect(euler.roll).toBeCloseTo(0, 5);
	});

	it("extracts roll rotation around Z axis accurately", () => {
		const angle = 0.3;
		const c = Math.cos(angle);
		const s = Math.sin(angle);
		// Column-major rotation around Z: col0=(c, s, 0, 0), col1=(-s, c, 0, 0)
		const rz = [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
		const euler = eulerFromMatrix4x4(rz);
		expect(euler.roll).toBeCloseTo(angle, 4);
		expect(euler.pitch).toBeCloseTo(0, 4);
		expect(euler.yaw).toBeCloseTo(0, 4);
	});
});

describe("selectPrimaryFaceIndex", () => {
	it("locks onto the larger primary speaker and resists distant background faces", () => {
		const candidates = [
			{ cx: 0.15, cy: 0.3, width: 0.12, height: 0.12 },
			{ cx: 0.52, cy: 0.48, width: 0.25, height: 0.28 },
		];
		expect(selectPrimaryFaceIndex(candidates, null)).toBe(1);
		expect(selectPrimaryFaceIndex(candidates, { cx: 0.5, cy: 0.5 })).toBe(1);
	});
});

describe("smoothFaceTrack & sampleFaceTrack", () => {
	it("holds visibility briefly during occlusion and smoothly fades afterward", () => {
		const base = {
			cx: 0.5,
			cy: 0.4,
			scale: 0.25,
			pitch: 0.1,
			yaw: -0.1,
			roll: 0.05,
			blendshapes: { jawOpen: 0.6, eyeBlinkLeft: 0.2 },
		};
		const frames = smoothFaceTrack([
			{ t: 0.0, detection: { ...base, t: 0.0 } },
			{ t: 0.1, detection: null }, // within 0.4s hold -> visibility 1
			{ t: 0.6, detection: null }, // inside fade window -> 0 < visibility < 1
			{ t: 1.1, detection: null }, // past fade window -> visibility 0
			{ t: 1.2, detection: { ...base, t: 1.2 } }, // re-acquired -> starts ramp smoothly
		]);
		expect(frames[0].visibility).toBe(1);
		expect(frames[1].visibility).toBe(1);
		expect(frames[2].visibility).toBeGreaterThan(0);
		expect(frames[2].visibility).toBeLessThan(1);
		expect(frames[3].visibility).toBe(0);
		expect(frames[4].visibility).toBeLessThan(1);
	});

	it("compensates head scale during side-profile yaw turns and rejects single-frame teleports", () => {
		expect(compensateYawScale(0.2, 0)).toBeCloseTo(0.2, 5);
		expect(compensateYawScale(0.2, 0.7)).toBeGreaterThan(0.23);

		const normal = {
			cx: 0.5,
			cy: 0.5,
			scale: 0.25,
			pitch: 0,
			yaw: 0,
			roll: 0,
			blendshapes: {},
		};
		const frames = smoothFaceTrack([
			{ t: 0.0, detection: { ...normal, t: 0.0 } },
			// Impossible single-frame jump to the far corner (background false positive)
			{ t: 0.1, detection: { ...normal, t: 0.1, cx: 0.95, cy: 0.95 } },
			{ t: 0.2, detection: { ...normal, t: 0.2, cx: 0.51, cy: 0.5 } },
		]);
		// Frame 1 should hold near 0.5 instead of teleporting to 0.95
		expect(frames[1].cx).toBeCloseTo(0.5, 2);
	});

	it("interpolates pose and blendshapes smoothly between keyframes", () => {
		const track: FaceTrackData = {
			version: FACE_TRACK_VERSION,
			sourcePath: "/tmp/cam.mp4",
			fps: 10,
			durationSec: 1,
			videoWidth: 1280,
			videoHeight: 720,
			frames: [
				{
					t: 0,
					cx: 0.4,
					cy: 0.4,
					scale: 0.2,
					pitch: 0,
					yaw: 0,
					roll: 0,
					blendshapes: { jawOpen: 0.2 },
					visibility: 1,
				},
				{
					t: 1,
					cx: 0.6,
					cy: 0.6,
					scale: 0.3,
					pitch: 0.2,
					yaw: 0.4,
					roll: -0.2,
					blendshapes: { jawOpen: 0.8 },
					visibility: 1,
				},
			],
		};

		const mid = sampleFaceTrack(track, 0.5);
		expect(mid).not.toBeNull();
		expect(mid?.cx).toBeCloseTo(0.5, 5);
		expect(mid?.cy).toBeCloseTo(0.5, 5);
		expect(mid?.scale).toBeCloseTo(0.25, 5);
		expect(mid?.yaw).toBeCloseTo(0.2, 5);
		expect(mid?.blendshapes.jawOpen).toBeCloseTo(0.5, 5);
	});

	it("computes a tight even-aligned head ROI at native 1:1 pixel density", () => {
		const roi = computeHeadMaskRoi({
			frames: [
				{
					t: 0,
					cx: 0.5,
					cy: 0.4,
					scale: 0.15,
					pitch: 0,
					yaw: 0,
					roll: 0,
					blendshapes: {},
					visibility: 1,
				},
			],
			videoW: 1920,
			videoH: 1080,
			userScale: 1.4,
			userOffsetX: 0,
			userOffsetY: -0.05,
		});
		expect(roi).not.toBeNull();
		expect(roi!.x % 2).toBe(0);
		expect(roi!.y % 2).toBe(0);
		expect(roi!.w % 2).toBe(0);
		expect(roi!.h % 2).toBe(0);
		expect(roi!.w).toBeLessThan(900);
		expect(roi!.renderW).toBe(roi!.w);
	});
});
