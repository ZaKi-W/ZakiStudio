// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VirtualHeadMaskCanvas } from "./VirtualHeadMaskCanvas";

const { draw, setRatio } = vi.hoisted(() => ({ draw: vi.fn(), setRatio: vi.fn() }));
vi.mock("three", async (importOriginal) => ({
	...(await importOriginal<typeof import("three")>()),
	WebGLRenderer: class {
		render = draw;
		setPixelRatio = setRatio;
		getRenderTarget = () => null;
		setClearColor = vi.fn();
		setSize = vi.fn();
		dispose = vi.fn();
	},
	PMREMGenerator: class {
		fromScene = () => ({ texture: null, dispose: vi.fn() });
		dispose = vi.fn();
	},
}));

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("reuses a paused mask until its time, inputs, viewport or WebGL context changes", async () => {
	let tick: FrameRequestCallback;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		tick = callback;
		return 1;
	});
	const videoEl = document.createElement("video");
	const track = {
		version: 2,
		sourcePath: "cam.mp4",
		fps: 30,
		durationSec: 1,
		videoWidth: 640,
		videoHeight: 480,
		frames: [],
	};
	const props = {
		videoEl,
		track,
		preset: "cardboard-box" as const,
		customSrc: "",
		scale: 1,
		offsetX: 0,
		offsetY: 0,
	};
	const { rerender, getByTestId } = render(<VirtualHeadMaskCanvas {...props} />);
	const canvas = getByTestId("virtual-head-mask-canvas");
	await Promise.resolve(); // The rig loads asynchronously.
	const expectOneDraw = () => {
		draw.mockClear();
		tick(0);
		tick(16);
		expect(draw).toHaveBeenCalledTimes(1);
	};
	expectOneDraw();
	rerender(<VirtualHeadMaskCanvas {...props} />);
	tick!(32);
	expect(draw).toHaveBeenCalledTimes(1);
	videoEl.currentTime = 0.5;
	expectOneDraw();
	rerender(<VirtualHeadMaskCanvas {...props} scale={1.2} />);
	expectOneDraw();
	rerender(<VirtualHeadMaskCanvas {...props} scale={1.2} track={{ ...track }} />);
	expectOneDraw();
	Object.defineProperty(videoEl, "videoWidth", { value: 800 });
	expectOneDraw();
	Object.defineProperty(canvas, "clientHeight", { value: 240 });
	expectOneDraw();
	vi.stubGlobal("devicePixelRatio", 2);
	expectOneDraw();
	expect(setRatio).toHaveBeenLastCalledWith(2);
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	expectOneDraw();
});
