import { Camera, Scene, WebGLRenderTarget } from "three";
import { describe, expect, it, vi } from "vitest";
import type { CompositorClipInput } from "@/native/contracts";
import type { SceneDescription } from "@/native/sceneDescription";
import {
	collectBakeTargets,
	computeBakeSegments,
	remapSceneForBakedClips,
} from "./headMaskExporter";
import { renderPackedFrame } from "./headMaskWebCodecs";

describe("computeBakeSegments", () => {
	it("merges nearby kept ranges and skips large cut-out gaps in long raw videos", () => {
		const segments = computeBakeSegments(
			[
				{ startSec: 12, endSec: 24 },
				{ startSec: 24.4, endSec: 35 }, // gap < 1s -> merged with first
				{ startSec: 110, endSec: 140 },
			],
			190,
			60,
		);

		expect(segments).not.toBeNull();
		expect(segments).toHaveLength(2);
		expect(segments![0].bakedOffsetSec).toBe(0);
		expect(segments![0].startSec).toBeLessThanOrEqual(12);
		expect(segments![0].endSec).toBeGreaterThanOrEqual(35);
		expect(segments![1].bakedOffsetSec).toBeCloseTo(segments![0].durationSec, 5);
		expect(segments![1].startSec).toBeLessThanOrEqual(110);
		expect(segments![1].endSec).toBeGreaterThanOrEqual(140);
	});

	it("returns null when kept ranges already cover >= 85% of the raw source", () => {
		const segments = computeBakeSegments([{ startSec: 2, endSec: 52 }], 54, 60);
		expect(segments).toBeNull();
	});
});

describe("remapSceneForBakedClips", () => {
	it("shifts per-clip region timestamps by the clip delta without touching untouched clips", () => {
		const clips: CompositorClipInput[] = [
			{
				screenPath: "/tmp/baked.mp4",
				webcamPath: "",
				sourceStartSec: 0.05,
				sourceEndSec: 12.05,
				webcamOffsetSec: 0,
				hasAudio: true,
			},
			{
				screenPath: "/tmp/baked.mp4",
				webcamPath: "",
				sourceStartSec: 23.15,
				sourceEndSec: 53.15,
				webcamOffsetSec: 0,
				hasAudio: true,
			},
		];
		const baseScene = {
			clips,
			zoomRegions: [
				{
					id: "z1",
					clipIndex: 1,
					startSec: 115,
					endSec: 120,
					scale: 1.5,
					focusX: 0.5,
					focusY: 0.5,
				},
			],
			annotations: [
				{
					id: "a1",
					clipIndex: 0,
					startSec: 15,
					endSec: 18,
					kind: "text",
					x: 0,
					y: 0,
					w: 1,
					h: 0.1,
					zIndex: 1,
				},
			],
			cameraFullscreenRegions: [],
			speedRegions: [],
			tilt3dRegions: [],
		} as unknown as SceneDescription;

		const deltas = new Map<number, number>([
			[0, -11.95],
			[1, -86.85],
		]);
		const remapped = remapSceneForBakedClips(baseScene, clips, deltas);
		expect(remapped.annotations[0].startSec).toBeCloseTo(3.05, 4);
		expect(remapped.annotations[0].endSec).toBeCloseTo(6.05, 4);
		expect(remapped.zoomRegions[0].startSec).toBeCloseTo(28.15, 4);
		expect(remapped.zoomRegions[0].endSec).toBeCloseTo(33.15, 4);
	});
});

it("keeps screen audio separate from a silent webcam across repeated cuts", () => {
	const clip = {
		screenPath: "screen.mp4",
		webcamPath: "cam.mp4",
		webcamOffsetSec: 1,
		sourceStartSec: 10,
		sourceEndSec: 12,
		hasAudio: true,
	};
	const targets = collectBakeTargets(
		[clip, { ...clip, sourceStartSec: 20, sourceEndSec: 25 }, { ...clip, webcamPath: "" }],
		false,
	);
	expect(targets).toMatchObject([
		{
			sourcePath: "cam.mp4",
			hasAudio: false,
			activeRanges: [
				{ startSec: 9, endSec: 11 },
				{ startSec: 19, endSec: 24 },
			],
		},
		{ sourcePath: "screen.mp4", hasAudio: true },
	]);
});

it("clears both packed halves when the face disappears after a visible frame", () => {
	const renderer = {
		setRenderTarget: vi.fn(),
		setClearColor: vi.fn(),
		clear: vi.fn(),
		render: vi.fn(),
	};
	const target = new WebGLRenderTarget(64, 64, { samples: 4 });
	const passes = [target, new Scene(), new Camera(), new Scene(), new Camera()] as const;
	renderPackedFrame(renderer, true, ...passes);
	expect(renderer.render).toHaveBeenCalledTimes(2);
	renderPackedFrame(renderer, false, ...passes);
	expect(renderer.setRenderTarget).toHaveBeenLastCalledWith(null);
	expect(renderer.setClearColor).toHaveBeenLastCalledWith(0, 1);
	expect(renderer.clear).toHaveBeenCalledOnce();
	expect(renderer.render).toHaveBeenCalledTimes(2);
	target.dispose();
});
