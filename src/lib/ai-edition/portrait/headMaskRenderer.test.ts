import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { computeHeadMaskRoi, createHeadMaskScene, resizeHeadMaskRoi } from "./headMaskRenderer";

it("restores the render target if environment capture fails mid-pass", () => {
	const original = new THREE.WebGLRenderTarget(2, 2);
	const temporary = new THREE.WebGLCubeRenderTarget(2);
	let current = original;
	const renderer = {
		getRenderTarget: () => current,
		setRenderTarget: (target: THREE.WebGLRenderTarget) => {
			current = target;
		},
	} as THREE.WebGLRenderer;
	const capture = vi.spyOn(THREE.PMREMGenerator.prototype, "fromScene").mockImplementation(() => {
		renderer.setRenderTarget(temporary);
		throw new Error("Cubemap capture failed");
	});
	try {
		const handle = createHeadMaskScene(2, 2, renderer);
		expect(capture).toHaveBeenCalledOnce();
		expect(current).toBe(original);
		expect(handle.scene.environment).toBeNull();
		expect(handle.scene.children.some((node) => node instanceof THREE.DirectionalLight)).toBe(true);
		handle.dispose();
	} finally {
		capture.mockRestore();
		original.dispose();
		temporary.dispose();
	}
});

const options = {
	videoW: 1920,
	videoH: 1080,
	userScale: 1,
	userOffsetX: 0,
	userOffsetY: 0,
	frames: [
		{
			t: 0,
			cx: 1,
			cy: 1,
			scale: 0.01,
			pitch: 0,
			yaw: 0,
			roll: 0,
			blendshapes: {},
			visibility: 1,
		},
	],
};

describe("head mask export bounds", () => {
	it("applies the encoder minimum only to the render buffer at the bottom right edge", () => {
		expect(computeHeadMaskRoi(options)).toEqual({
			x: 1900,
			y: 1060,
			w: 20,
			h: 20,
			renderW: 64,
			renderH: 64,
		});
	});

	it("skips a crop entirely outside the source", () => {
		expect(computeHeadMaskRoi({ ...options, userOffsetX: 2 })).toBeNull();
	});

	it("preserves the source projection for narrow crops across encoder changes", () => {
		const crop = { x: 24, y: 60, w: 3000, h: 120 };
		const packed = resizeHeadMaskRoi(crop, 960, 1080);
		expect(packed).toEqual({ ...crop, renderW: 960, renderH: 64 });
		expect(resizeHeadMaskRoi(packed, 768, 768)).toEqual({
			...crop,
			renderW: 768,
			renderH: 64,
		});
	});
});
