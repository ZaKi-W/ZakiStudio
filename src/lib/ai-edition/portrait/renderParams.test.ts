import { describe, expect, it } from "vitest";
import {
	MATTE_ALPHA_OFFSET,
	MATTE_ALPHA_SCALE,
	PORTRAIT_MODE_CODE,
	type PortraitRenderInputs,
	resolvePortraitRenderParams,
} from "./renderParams";

const base: PortraitRenderInputs = {
	mode: "cutout",
	blurStrength: 0.5,
	outlineEnabled: false,
	outlineColor: "#ffffff",
	outlineWidth: 4,
	outputHeight: 1080,
	matteHeight: 1080,
};

describe("resolvePortraitRenderParams", () => {
	it("maps every mode to the documented shader code", () => {
		expect(PORTRAIT_MODE_CODE).toEqual({ none: 0, cutout: 1, blur: 2, virtual: 3 });
		for (const mode of ["none", "cutout", "blur", "virtual"] as const) {
			expect(resolvePortraitRenderParams({ ...base, mode }).modeCode).toBe(
				PORTRAIT_MODE_CODE[mode],
			);
		}
	});

	it("disables the effect and outline for mode none regardless of the toggle", () => {
		const params = resolvePortraitRenderParams({
			...base,
			mode: "none",
			outlineEnabled: true,
		});
		expect(params.needsMatte).toBe(false);
		expect(params.outlineEnabled).toBe(false);
		expect(params.outlineRadiusTexels).toBe(0);
	});

	it("restores limited-range alpha with a clamp-ready scale and offset", () => {
		const params = resolvePortraitRenderParams(base);
		expect(params.alphaScale).toBe(MATTE_ALPHA_SCALE);
		expect(params.alphaOffset).toBe(MATTE_ALPHA_OFFSET);
		expect(params.alphaScale * (16 / 255) + params.alphaOffset).toBeCloseTo(0);
		expect(params.alphaScale * (235 / 255) + params.alphaOffset).toBeCloseTo(1);
	});

	it("scales blur radius with the render height", () => {
		expect(
			resolvePortraitRenderParams({ ...base, mode: "blur", blurStrength: 1 }).blurRadiusPx,
		).toBe(24);
		expect(
			resolvePortraitRenderParams({
				...base,
				mode: "blur",
				blurStrength: 0.5,
				outputHeight: 540,
			}).blurRadiusPx,
		).toBe(6);
	});

	it("clamps an out-of-range blur strength before deriving the radius", () => {
		expect(
			resolvePortraitRenderParams({ ...base, mode: "blur", blurStrength: 9 }).blurRadiusPx,
		).toBe(24);
		expect(
			resolvePortraitRenderParams({ ...base, mode: "blur", blurStrength: -2 }).blurRadiusPx,
		).toBe(0);
	});

	it("rescales outline width from 1080p output pixels to matte texels", () => {
		const params = resolvePortraitRenderParams({
			...base,
			outlineEnabled: true,
			outlineWidth: 8,
			matteHeight: 540,
		});
		expect(params.outlineEnabled).toBe(true);
		expect(params.outlineRadiusTexels).toBe(4);
	});

	it("does not dilate at all for a zero outline width", () => {
		const params = resolvePortraitRenderParams({
			...base,
			outlineEnabled: true,
			outlineWidth: 0,
		});
		expect(params.outlineEnabled).toBe(true);
		expect(params.outlineRadiusTexels).toBe(0);
	});

	it("normalises the outline colour so preview and export agree", () => {
		expect(resolvePortraitRenderParams({ ...base, outlineColor: "#FFF" }).outlineColor).toBe(
			"#ffffff",
		);
		expect(
			resolvePortraitRenderParams({ ...base, outlineColor: "not-a-colour" }).outlineColor,
		).toBe("#ffffff");
	});

	it("keeps edge feathering inside 1..3 matte texels", () => {
		expect(resolvePortraitRenderParams({ ...base, matteHeight: 360 }).edgeFeatherTexels).toBe(1);
		expect(resolvePortraitRenderParams({ ...base, matteHeight: 720 }).edgeFeatherTexels).toBe(1);
		expect(resolvePortraitRenderParams({ ...base, matteHeight: 2160 }).edgeFeatherTexels).toBe(3);
	});

	it("falls back to 1080p for unusable dimensions instead of emitting NaN", () => {
		const params = resolvePortraitRenderParams({
			...base,
			outlineEnabled: true,
			outputHeight: Number.NaN,
			matteHeight: 0,
		});
		expect(Number.isFinite(params.blurRadiusPx)).toBe(true);
		expect(Number.isFinite(params.outlineRadiusTexels)).toBe(true);
		expect(Number.isFinite(params.edgeFeatherTexels)).toBe(true);
	});
});
