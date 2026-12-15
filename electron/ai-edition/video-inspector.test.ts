import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { extractVideoAudioDataUrl, extractVideoFrames } from "./video-inspector";

vi.mock("node:child_process", () => ({
	spawn: vi.fn(() => {
		throw new Error("Stop before starting a process");
	}),
}));
vi.mock("../media/audioPeaks", () => ({
	resolveFfmpeg: () => "/packaged/ffmpeg-shared.exe",
}));

it("uses the packaged FFmpeg for both video frames and audio", async () => {
	await extractVideoFrames("test.mp4", 2, { maxFrames: 1 });
	await extractVideoAudioDataUrl("test.mp4");
	expect(vi.mocked(spawn).mock.calls.map(([binary]) => binary)).toEqual([
		"/packaged/ffmpeg-shared.exe",
		"/packaged/ffmpeg-shared.exe",
	]);
});
