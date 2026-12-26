import { afterEach, expect, it, vi } from "vitest";
import { FACE_TRACK_VERSION } from "./faceTrack";
import { extractFaceTrackFromVideo } from "./faceTrackExtractor";

const createFromOptions = vi.hoisted(() => vi.fn());

vi.mock("@mediapipe/tasks-vision", () => ({
	FilesetResolver: { forVisionTasks: vi.fn() },
	FaceLandmarker: { createFromOptions },
}));

vi.mock("@/components/video-editor/projectPersistence", () => ({ toFileUrl: vi.fn() }));

afterEach(() => {
	vi.unstubAllGlobals();
});

it("tracks the same speaker when another face grows larger, including on CPU fallback", async () => {
	const face = (cx: number, size: number) => [
		{ x: cx - size / 2, y: 0.5 - size / 2 },
		{ x: cx + size / 2, y: 0.5 + size / 2 },
	];
	const detectForVideo = vi
		.fn()
		.mockReturnValueOnce({ faceLandmarks: [face(0.75, 0.18), face(0.25, 0.2)] })
		.mockReturnValueOnce({ faceLandmarks: [face(0.75, 0.23), face(0.27, 0.2)] });
	createFromOptions
		.mockRejectedValueOnce(new Error("GPU unavailable"))
		.mockResolvedValueOnce({ detectForVideo });
	const extractSampleFrames = vi.fn(async ({ fps }: { fps: number }) => ({
		frames: [new Uint8Array(1), new Uint8Array(1)],
		fps,
		durationSec: 2 / fps,
		videoWidth: 1280,
		videoHeight: 720,
	}));
	vi.stubGlobal("window", { electronAPI: { headMask: { extractSampleFrames } } });
	vi.stubGlobal("createImageBitmap", async () => ({ close: vi.fn() }));

	const track = await extractFaceTrackFromVideo("/tmp/camera.mp4");
	expect(createFromOptions.mock.calls.map(([, options]) => options.numFaces)).toEqual([2, 2]);
	expect(track.fps).toBe(15);
	expect(track.version).toBe(FACE_TRACK_VERSION);
	expect(track.version).toBeGreaterThan(1);
	expect(track.frames[0].cx).toBeCloseTo(0.25);
	expect(track.frames[1].cx).toBeGreaterThan(0.25);
	expect(track.frames[1].cx).toBeLessThan(0.28);
});
