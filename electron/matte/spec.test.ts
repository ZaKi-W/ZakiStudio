import { describe, expect, it } from "vitest";
import {
	MATTE_DEFAULT_LONG_EDGE_PX,
	MATTE_MAX_LONG_EDGE_PX,
	MATTE_MIN_LONG_EDGE_PX,
	resolveMatteDimensions,
} from "./spec";

describe("resolveMatteDimensions", () => {
	it("keeps the source size when it is already within the target long edge", () => {
		// Never upscale: a matte larger than its source carries no information the
		// engine produced, and the extra pixels would only cost preview decode time.
		expect(resolveMatteDimensions(1280, 720)).toEqual({ width: 1280, height: 720 });
		expect(resolveMatteDimensions(640, 480)).toEqual({ width: 640, height: 480 });
	});

	it("scales the long edge down to the target, preserving the aspect ratio", () => {
		expect(resolveMatteDimensions(1920, 1080, 1280)).toEqual({ width: 1280, height: 720 });
		expect(resolveMatteDimensions(3840, 2160, 1280)).toEqual({ width: 1280, height: 720 });
		// Portrait camera: the LONG edge is the height.
		expect(resolveMatteDimensions(1080, 1920, 1280)).toEqual({ width: 720, height: 1280 });
	});

	it("uses the default long edge when none is requested", () => {
		expect(resolveMatteDimensions(1920, 1080)).toEqual({
			width: MATTE_DEFAULT_LONG_EDGE_PX,
			height: 720,
		});
	});

	it("clamps a requested long edge into the supported range", () => {
		expect(resolveMatteDimensions(3840, 2160, 1).width).toBeGreaterThanOrEqual(
			MATTE_MIN_LONG_EDGE_PX,
		);
		expect(resolveMatteDimensions(7680, 4320, 999_999).width).toBeLessThanOrEqual(
			MATTE_MAX_LONG_EDGE_PX,
		);
	});

	it("falls back to the default for a non-finite request", () => {
		expect(resolveMatteDimensions(1920, 1080, Number.NaN).width).toBe(MATTE_DEFAULT_LONG_EDGE_PX);
		expect(resolveMatteDimensions(1920, 1080, Number.POSITIVE_INFINITY).width).toBe(
			MATTE_DEFAULT_LONG_EDGE_PX,
		);
	});

	it("always returns even dimensions", () => {
		// H.264 4:2:0 subsamples chroma at half resolution on both axes; an odd
		// dimension has no valid subsampling and the encoder rejects or pads it.
		const cases: Array<[number, number, number]> = [
			[1921, 1081, 1280],
			[1366, 768, 1000],
			[1080, 1920, 999],
			[777, 555, 300],
			[3, 3, 64],
		];
		for (const [w, h, longEdge] of cases) {
			const dims = resolveMatteDimensions(w, h, longEdge);
			expect(dims.width % 2).toBe(0);
			expect(dims.height % 2).toBe(0);
			expect(dims.width).toBeGreaterThanOrEqual(2);
			expect(dims.height).toBeGreaterThanOrEqual(2);
		}
	});

	it("survives a degenerate source size instead of producing NaN", () => {
		expect(resolveMatteDimensions(0, 0)).toEqual({ width: 2, height: 2 });
		expect(resolveMatteDimensions(-10, -10)).toEqual({ width: 2, height: 2 });
	});
});
