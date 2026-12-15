import { describe, expect, it } from "vitest";
import {
	isCameraOnlyMedia,
	normalizeProjectMedia,
	normalizeRecordingMode,
	normalizeRecordingSession,
} from "./recordingSession";

describe("normalizeRecordingMode", () => {
	it("accepts the two known modes", () => {
		expect(normalizeRecordingMode("screen")).toBe("screen");
		expect(normalizeRecordingMode("camera-only")).toBe("camera-only");
	});

	it("falls back to screen for anything unrecognised", () => {
		expect(normalizeRecordingMode(undefined)).toBe("screen");
		expect(normalizeRecordingMode(null)).toBe("screen");
		expect(normalizeRecordingMode("camera")).toBe("screen");
		expect(normalizeRecordingMode("Camera-Only")).toBe("screen");
		expect(normalizeRecordingMode(1)).toBe("screen");
		expect(normalizeRecordingMode({ mode: "camera-only" })).toBe("screen");
	});
});

describe("isCameraOnlyMedia", () => {
	it("is true only for a camera-only session", () => {
		expect(isCameraOnlyMedia({ recordingMode: "camera-only" })).toBe(true);
		expect(isCameraOnlyMedia({ recordingMode: "screen" })).toBe(false);
	});

	it("treats a missing mode as a screen recording", () => {
		expect(isCameraOnlyMedia({})).toBe(false);
		expect(isCameraOnlyMedia(null)).toBe(false);
		expect(isCameraOnlyMedia(undefined)).toBe(false);
	});
});

describe("normalizeProjectMedia recordingMode", () => {
	it("keeps camera-only", () => {
		expect(
			normalizeProjectMedia({
				screenVideoPath: "/rec/a.webm",
				recordingMode: "camera-only",
			}),
		).toEqual({ screenVideoPath: "/rec/a.webm", recordingMode: "camera-only" });
	});

	it("omits the default screen mode so old projects round-trip unchanged", () => {
		const media = normalizeProjectMedia({
			screenVideoPath: "/rec/a.webm",
			recordingMode: "screen",
		});
		expect(media).toEqual({ screenVideoPath: "/rec/a.webm" });
		expect(media && "recordingMode" in media).toBe(false);
	});

	it("omits an unrecognised mode instead of persisting it", () => {
		expect(
			normalizeProjectMedia({
				screenVideoPath: "/rec/a.webm",
				recordingMode: "hologram",
			}),
		).toEqual({ screenVideoPath: "/rec/a.webm" });
	});

	it("still requires a screen video path", () => {
		expect(normalizeProjectMedia({ recordingMode: "camera-only" })).toBeNull();
	});

	it("keeps the camera-only mode alongside a webcam path", () => {
		expect(
			normalizeProjectMedia({
				screenVideoPath: "/rec/a.webm",
				webcamVideoPath: "/rec/a-webcam.webm",
				recordingMode: "camera-only",
			}),
		).toEqual({
			screenVideoPath: "/rec/a.webm",
			webcamVideoPath: "/rec/a-webcam.webm",
			recordingMode: "camera-only",
		});
	});
});

describe("normalizeRecordingSession recordingMode", () => {
	it("carries camera-only through with createdAt", () => {
		expect(
			normalizeRecordingSession({
				screenVideoPath: "/rec/a.webm",
				createdAt: 1700000000000,
				recordingMode: "camera-only",
			}),
		).toEqual({
			screenVideoPath: "/rec/a.webm",
			createdAt: 1700000000000,
			recordingMode: "camera-only",
		});
	});

	it("leaves a legacy session without a mode untouched", () => {
		expect(
			normalizeRecordingSession({
				screenVideoPath: "/rec/a.webm",
				createdAt: 1700000000000,
			}),
		).toEqual({ screenVideoPath: "/rec/a.webm", createdAt: 1700000000000 });
	});
});
