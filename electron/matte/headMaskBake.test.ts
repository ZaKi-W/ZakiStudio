import { describe, expect, it } from "vitest";
import { buildHeadMaskBakeArgs, splitMjpegFrames } from "./headMaskBake";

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
		expect(args[fcIdx + 1]).toContain("[1:v]vflip,split=2");
		expect(args[fcIdx + 1]).toContain("alphaextract");
		expect(args[fcIdx + 1]).toContain("blend=all_mode=lighten");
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
