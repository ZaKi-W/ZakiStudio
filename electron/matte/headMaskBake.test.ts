import { describe, expect, it } from "vitest";
import { buildHeadMaskBakeArgs, hasAudioStream, splitMjpegFrames } from "./headMaskBake";

describe("buildHeadMaskBakeArgs", () => {
	it("builds a rawvideo RGBA + vflip overlay pipeline with VideoToolbox on macOS", () => {
		const args = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			mattePath: null,
			width: 640,
			height: 360,
			fps: 20,
			bakedVideoPath: "/tmp/out/baked-camera.mp4",
			bakedMattePath: null,
			platform: "darwin",
		});

		expect(args).toContain("rawvideo");
		expect(args).toContain("rgba");
		expect(args).toContain("640x360");
		expect(args).toContain("h264_videotoolbox");
		expect(args).toContain("aac");
		const fcIdx = args.indexOf("-filter_complex");
		expect(fcIdx).toBeGreaterThan(-1);
		expect(args[fcIdx + 1]).toContain("[1:v]vflip");
		expect(args[fcIdx + 1]).toContain("overlay=0:0:shortest=1:format=auto");
		expect(args[fcIdx + 1]).not.toContain("alphaextract");
	});

	it("uses libx264 ultrafast on non-macOS and unions head mask alpha into portrait matte", () => {
		const args = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			mattePath: "/tmp/matte.mp4",
			width: 640,
			height: 360,
			fps: 20,
			bakedVideoPath: "/tmp/out/baked-camera.mp4",
			bakedMattePath: "/tmp/out/baked-matte.mp4",
			platform: "win32",
		});

		expect(args).toContain("libx264");
		expect(args).toContain("ultrafast");
		expect(args).toContain("/tmp/matte.mp4");
		expect(args).toContain("/tmp/out/baked-matte.mp4");
		const fcIdx = args.indexOf("-filter_complex");
		expect(fcIdx).toBeGreaterThan(-1);
		expect(args[fcIdx + 1]).toContain("[1:v]vflip[masksrc];[masksrc]split=2");
		expect(args[fcIdx + 1]).toContain("alphaextract");
		expect(args[fcIdx + 1]).toContain("blend=all_mode=lighten");
	});

	it("uses direct ROI overlay without scale2ref when crop matches render dims 1:1", () => {
		const args = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			mattePath: null,
			width: 480,
			height: 480,
			fps: 18,
			bakedVideoPath: "/tmp/out/baked-camera.mp4",
			bakedMattePath: null,
			crop: { x: 720, y: 180, w: 480, h: 480, videoW: 1920, videoH: 1080 },
			platform: "darwin",
		});

		expect(args).toContain("-hwaccel");
		expect(args).toContain("videotoolbox");
		const fcIdx = args.indexOf("-filter_complex");
		expect(args[fcIdx + 1]).toContain(
			"overlay=x=720:y=180:shortest=1:format=auto:alpha=premultiplied",
		);
		expect(args[fcIdx + 1]).not.toContain("scale2ref");
	});

	it("builds an alphamerge pipeline for WebCodecs packed RGB+Alpha H.264 streams", () => {
		const args = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			mattePath: null,
			width: 720,
			height: 720,
			fps: 60,
			bakedVideoPath: "/tmp/out/baked-camera.mp4",
			bakedMattePath: null,
			inputFormat: "h264-packed",
			crop: { x: 600, y: 180, w: 720, h: 720, videoW: 1920, videoH: 1080 },
			platform: "darwin",
		});

		expect(args).toContain("h264");
		expect(args).not.toContain("rawvideo");
		const fcIdx = args.indexOf("-filter_complex");
		expect(args[fcIdx + 1]).toContain("crop=iw/2:ih:0:0,format=rgba[prgb]");
		expect(args[fcIdx + 1]).toContain("crop=iw/2:ih:iw/2:0,format=gray[pa]");
		expect(args[fcIdx + 1]).toContain("alphamerge");
		expect(args[fcIdx + 1]).toContain(
			"overlay=x=600:y=180:shortest=1:format=auto:alpha=premultiplied",
		);
	});

	it("builds a segment-concat pipeline when baking only kept timeline segments", () => {
		const args = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/raw-3min.mp4",
			mattePath: null,
			width: 960,
			height: 724,
			fps: 60,
			bakedVideoPath: "/tmp/out/baked-camera.mp4",
			bakedMattePath: null,
			inputFormat: "h264-packed",
			hasAudio: true,
			segments: [
				{ startSec: 10, durationSec: 20 },
				{ startSec: 95, durationSec: 34 },
			],
			crop: { x: 240, y: 0, w: 1434, h: 1080, videoW: 1920, videoH: 1080 },
			platform: "darwin",
		});

		expect(args.filter((a) => a === "-ss")).toHaveLength(2);
		expect(args.filter((a) => a === "/tmp/raw-3min.mp4")).toHaveLength(2);
		expect(args).toContain("-bf");
		expect(args).toContain("-prio_speed");
		const fcIdx = args.indexOf("-filter_complex");
		expect(args[fcIdx + 1]).toContain("concat=n=2:v=1:a=1[basev][basea]");
		expect(args[fcIdx + 1]).toContain("[2:v]split=2[pl][pr]");
		expect(args[fcIdx + 1]).toContain("[basev][masksrc]overlay=x=240:y=0");
		expect(args).toContain("[basea]");
	});

	it.each([1, 2])("omits audio filters for %i silent segment(s)", (count) => {
		const args = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			width: 640,
			height: 360,
			fps: 30,
			bakedVideoPath: "/tmp/out.mp4",
			bakedMattePath: null,
			inputFormat: "h264-packed",
			hasAudio: false,
			segments: Array.from({ length: count }, (_, i) => ({ startSec: i * 10, durationSec: 2 })),
			platform: "linux",
		});
		const graph = args[args.indexOf("-filter_complex") + 1];
		expect(graph).not.toMatch(/\[\d+:a\]|atrim|\[basea\]/);
		expect(args).toContain("-an");
		expect(args).not.toContain("aac");
		if (count > 1) expect(graph).toContain("concat=n=2:v=1:a=0[basev]");
	});

	it("clamps invalid fps into safe bounds", () => {
		const low = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			width: 640,
			height: 360,
			fps: 2,
			bakedVideoPath: "/tmp/out.mp4",
			bakedMattePath: null,
			platform: "linux",
		});
		const high = buildHeadMaskBakeArgs({
			sourcePath: "/tmp/cam.mp4",
			width: 640,
			height: 360,
			fps: 240,
			bakedVideoPath: "/tmp/out.mp4",
			bakedMattePath: null,
			platform: "linux",
		});
		expect(low[low.indexOf("-r") + 1]).toBe("10");
		expect(high[high.indexOf("-r") + 1]).toBe("60");
	});
});

describe("splitMjpegFrames", () => {
	it("splits concatenated JPEG buffers by SOI/EOI markers", () => {
		const f1 = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
		const f2 = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xcc, 0xff, 0xd9]);
		const frames = splitMjpegFrames(Buffer.concat([f1, f2]));
		expect(frames).toHaveLength(2);
		expect(Array.from(frames[0])).toEqual(Array.from(f1));
		expect(Array.from(frames[1])).toEqual(Array.from(f2));
	});
});

describe("hasAudioStream", () => {
	it("detects an audio stream with track ID and language metadata", () => {
		expect(hasAudioStream("  Stream #0:1[0x2](eng): Audio: aac (LC), 48000 Hz")).toBe(true);
	});

	it("ignores video-only files and unrelated metadata", () => {
		expect(hasAudioStream("  title: Audio: preview\n  Stream #0:0: Video: h264")).toBe(false);
	});
});
