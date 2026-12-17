import { describe, expect, it, vi } from "vitest";
import {
	collectEffectiveClipDims,
	collectUsedAssetDims,
	pickExtremeDims,
} from "@/lib/ai-edition/document/outputFormat";
import {
	type AxcutAsset,
	type AxcutClip,
	type AxcutDocument,
	axcutSchemaVersion,
} from "@/lib/ai-edition/schema";
import { calculateSpeedAdjustedDurationSec } from "@/lib/ai-edition/timeline/speed";
import { buildSceneDescription } from "@/native/sceneDescription";
import { formatElapsedDuration, sanitizeExportFileName, saveCompanionSrt } from "./ExportDialog";

function asset(p: Partial<AxcutAsset> & Pick<AxcutAsset, "id">): AxcutAsset {
	return {
		kind: "video",
		label: "asset",
		originalPath: "/tmp/a.mp4",
		cameraTrack: null,
		...p,
	};
}

function clip(p: Partial<AxcutClip> & Pick<AxcutClip, "id" | "assetId">): AxcutClip {
	return {
		sourceStartSec: 0,
		sourceEndSec: 10,
		timelineStartSec: 0,
		timelineEndSec: 10,
		wordRefs: [],
		origin: "user",
		reason: "",
		...p,
	};
}

function doc(assets: AxcutAsset[], clips: AxcutClip[]): AxcutDocument {
	return {
		schemaVersion: axcutSchemaVersion,
		project: {
			id: "proj_1",
			title: "Test",
			createdAt: "2026-06-26T10:00:00Z",
			updatedAt: "2026-06-26T10:00:00Z",
			primaryAssetId: assets[0]?.id ?? "asset_1",
		},
		assets,
		transcript: null,
		transcripts: [],
		timeline: {
			smartMarkers: [],
			clips,
			gaps: [],
			trimRanges: [],
			muteRanges: [],
			speedRanges: [],
			captionRanges: [],
		},
		annotations: [],
		zoomRanges: [],
		legacyEditor: null,
	};
}

describe("pickExtremeDims", () => {
	it("picks the largest by pixel count", () => {
		const items = [
			{ width: 640, height: 360 },
			{ width: 1920, height: 1080 },
			{ width: 100, height: 100 },
		];
		expect(pickExtremeDims(items, "largest")).toEqual({ width: 1920, height: 1080 });
	});

	it("picks the smallest by pixel count", () => {
		const items = [
			{ width: 640, height: 360 },
			{ width: 1920, height: 1080 },
			{ width: 100, height: 100 },
		];
		expect(pickExtremeDims(items, "smallest")).toEqual({ width: 100, height: 100 });
	});

	it("ignores zero/invalid dims and returns null when nothing usable remains", () => {
		expect(pickExtremeDims([{ width: 0, height: 0 }], "largest")).toBeNull();
		expect(pickExtremeDims([], "largest")).toBeNull();
	});
});

describe("collectEffectiveClipDims", () => {
	it("uses the CROP's true pixel size for a cropped clip, not the full asset resolution", () => {
		// The reported bug: a 1920x1080 (16:9) source cropped to an exact 9:16 vertical
		// strip must be sized off the crop's own ~340x1080 footprint, not 1920x1080.
		const a = asset({ id: "a1", video: { codec: "h264", width: 1920, height: 1080, fps: 30 } });
		const cropW = (9 / 16) * (1080 / 1920);
		const clips = [
			clip({
				id: "c1",
				assetId: "a1",
				cropRegion: { x: (1 - cropW) / 2, y: 0, width: cropW, height: 1 },
			}),
		];
		const dims = collectEffectiveClipDims(doc([a], clips), {});
		expect(dims).toHaveLength(1);
		expect(dims[0].height).toBe(1080);
		// ~608px wide (1920 * cropW, rounded to even) — nowhere near the full 1920.
		expect(dims[0].width).toBeLessThan(700);
		expect(dims[0].width).toBeGreaterThan(600);
	});

	it("treats an unset cropRegion as the identity crop (full asset size)", () => {
		const a = asset({ id: "a1", video: { codec: "h264", width: 1920, height: 1080, fps: 30 } });
		const clips = [clip({ id: "c1", assetId: "a1" })];
		expect(collectEffectiveClipDims(doc([a], clips), {})).toEqual([{ width: 1920, height: 1080 }]);
	});

	it("resolves the same asset cropped differently across two clips to two different sizes", () => {
		const a = asset({ id: "a1", video: { codec: "h264", width: 1920, height: 1080, fps: 30 } });
		const clips = [
			clip({ id: "c1", assetId: "a1" }),
			clip({
				id: "c2",
				assetId: "a1",
				cropRegion: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
			}),
		];
		const dims = collectEffectiveClipDims(doc([a], clips), {});
		expect(dims).toEqual([
			{ width: 1920, height: 1080 },
			{ width: 960, height: 540 },
		]);
	});

	it("falls back to raw (uncropped) asset dims while nothing has probed yet", () => {
		const a = asset({ id: "a1" }); // no `.video` — not probed yet
		const clips = [clip({ id: "c1", assetId: "a1" })];
		expect(collectEffectiveClipDims(doc([a], clips), { a1: { width: 1280, height: 720 } })).toEqual(
			[{ width: 1280, height: 720 }],
		);
	});
});

describe("collectUsedAssetDims", () => {
	it("only considers assets actually referenced by a clip", () => {
		const used = asset({
			id: "used",
			video: { codec: "h264", width: 1920, height: 1080, fps: 30 },
		});
		const unused = asset({
			id: "unused",
			video: { codec: "h264", width: 3840, height: 2160, fps: 30 },
		});
		const clips = [clip({ id: "c1", assetId: "used" })];
		expect(collectUsedAssetDims(doc([used, unused], clips), {})).toEqual([
			{ width: 1920, height: 1080 },
		]);
	});
});

describe("sanitizeExportFileName", () => {
	it("preserves Chinese and other Unicode project titles", () => {
		expect(sanitizeExportFileName("产品演示 v2", "mp4")).toBe("产品演示 v2.mp4");
		expect(sanitizeExportFileName("デモ動画", "gif")).toBe("デモ動画.gif");
	});

	it("strips filesystem-forbidden characters and falls back when empty", () => {
		expect(sanitizeExportFileName("demo: part 1/2?", "mp4")).toBe("demo_ part 1_2.mp4");
		expect(sanitizeExportFileName("   ...///   ", "mp4")).toBe("export.mp4");
	});
});

describe("calculateSpeedAdjustedDurationSec", () => {
	it("scales sped-up and slowed-down spans accurately across clips", () => {
		const clips = [
			{ sourceStartSec: 0, sourceEndSec: 10 },
			{ sourceStartSec: 0, sourceEndSec: 8 },
		];
		const speeds = [
			// Clip 0: [2, 6] at 2x -> 4s becomes 2s; total for clip 0 = 6 + 2 = 8s
			{ startSec: 2, endSec: 6, speed: 2, clipIndex: 0 },
			// Clip 1: [0, 4] at 0.5x -> 4s becomes 8s; total for clip 1 = 8 + 4 = 12s
			{ startSec: 0, endSec: 4, speed: 0.5, clipIndex: 1 },
		];
		expect(calculateSpeedAdjustedDurationSec(clips, speeds)).toBeCloseTo(20, 6);
	});
});

describe("buildSceneDescription mosaic export", () => {
	it("projects mosaicRegions (pixelate, blur, solid) into native SceneAnnotations", () => {
		const a = asset({ id: "a1", video: { codec: "h264", width: 1920, height: 1080, fps: 30 } });
		const baseDoc = doc([a], [clip({ id: "c1", assetId: "a1" })]);
		baseDoc.legacyEditor = {
			mosaicRegions: [
				{
					id: "m1",
					startMs: 1000,
					endMs: 3000,
					x: 10,
					y: 20,
					width: 30,
					height: 25,
					style: "pixelate",
					shape: "rectangle",
					intensity: 16,
					borderRadius: 0,
					color: "#000000",
					followZoom: true,
				},
				{
					id: "m2",
					startMs: 4000,
					endMs: 6000,
					x: 50,
					y: 50,
					width: 20,
					height: 20,
					style: "blur",
					shape: "ellipse",
					intensity: 24,
					borderRadius: 0,
					color: "#000000",
					followZoom: true,
				},
				{
					id: "m3",
					startMs: 6000,
					endMs: 8000,
					x: 0,
					y: 0,
					width: 40,
					height: 15,
					style: "solid",
					shape: "rounded",
					intensity: 12,
					borderRadius: 8,
					color: "#111827",
					followZoom: true,
				},
			],
		};

		const scene = buildSceneDescription(baseDoc);
		expect(scene.annotations).toHaveLength(3);
		expect(scene.annotations[0]).toMatchObject({
			kind: "blur",
			startSec: 1,
			endSec: 3,
			x: 0.1,
			y: 0.2,
			w: 0.3,
			h: 0.25,
			zIndex: -100,
			followZoom: true,
			blur: { style: "mosaic", shape: "rectangle", blockSize: 32, tintAlpha: 0 },
		});
		expect(scene.annotations[1]).toMatchObject({
			kind: "blur",
			startSec: 4,
			endSec: 6,
			zIndex: -99,
			followZoom: true,
			blur: { style: "blur", shape: "oval", intensity: 96, tintAlpha: 0.06 },
		});
		expect(scene.annotations[2]).toMatchObject({
			kind: "text",
			startSec: 6,
			endSec: 8,
			text: { backgroundColor: "#111827", color: "transparent" },
		});
	});
});

describe("buildSceneDescription tilt3D export", () => {
	it("projects tilt3DRegions into native tilt3dRegions with normalized scale and translation", () => {
		const a = asset({ id: "a1", video: { codec: "h264", width: 1920, height: 1080, fps: 30 } });
		const baseDoc = doc([a], [clip({ id: "c1", assetId: "a1" })]);
		baseDoc.legacyEditor = {
			tilt3DRegions: [
				{
					id: "t1",
					startMs: 2000,
					endMs: 5000,
					preset: "iso",
					rotationX: -12,
					rotationY: -20,
					rotationZ: -2,
					scale: 1.25,
					translateX: 5,
					translateY: -3,
				},
			],
		};

		const scene = buildSceneDescription(baseDoc);
		expect(scene.tilt3dRegions).toHaveLength(1);
		expect(scene.tilt3dRegions[0]).toMatchObject({
			startSec: 2,
			endSec: 5,
			rotationX: -12,
			rotationY: -20,
			rotationZ: -2,
			scale: 1.25,
			translateX: 5,
			translateY: -3,
		});
	});
});

describe("formatElapsedDuration", () => {
	it("formats sub-minute durations to one decimal place", () => {
		expect(formatElapsedDuration(0)).toBe("0.0s");
		expect(formatElapsedDuration(4.84)).toBe("4.8s");
		expect(formatElapsedDuration(59.4)).toBe("59.4s");
	});

	it("formats minute and hour durations cleanly", () => {
		expect(formatElapsedDuration(72.3)).toBe("1m 12s");
		expect(formatElapsedDuration(3665)).toBe("1h 1m 5s");
	});
});

describe("saveCompanionSrt", () => {
	it("retains the actual subtitle path when the user chooses a different name", async () => {
		const write = vi.fn(async () => ({ success: true, path: "/other.srt" }));
		expect(await saveCompanionSrt("/demo.mp4", "字幕", write)).toEqual({
			status: "saved",
			path: "/other.srt",
		});
		expect(write).toHaveBeenCalledWith(new TextEncoder().encode("字幕").buffer, "/demo.srt");
	});

	it("distinguishes a canceled subtitle save from a failed write or rejected IPC", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			expect(
				await saveCompanionSrt("/demo.mp4", "a", async () => ({ success: false, canceled: true })),
			).toEqual({ status: "canceled" });
			expect(await saveCompanionSrt("/demo.mp4", "a", async () => ({ success: false }))).toEqual({
				status: "failed",
			});
			expect(
				await saveCompanionSrt("/demo.mp4", "a", async () => {
					throw new Error("IPC");
				}),
			).toEqual({ status: "failed" });
		} finally {
			warn.mockRestore();
		}
	});
});
