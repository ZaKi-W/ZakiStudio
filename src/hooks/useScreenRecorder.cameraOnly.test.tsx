// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/contexts/I18nContext", () => ({
	useScopedT: () => (key: string) => key,
}));

vi.mock("sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("@fix-webm-duration/fix", () => ({
	fixWebmDuration: vi.fn(async (blob: Blob) => blob),
}));

import { acquireCameraOnlyStream, useScreenRecorder } from "./useScreenRecorder";

type ElectronAPI = Window["electronAPI"];
type RecorderView = { result: { current: ReturnType<typeof useScreenRecorder> } };

let api: Record<string, ReturnType<typeof vi.fn>>;
let recorders: FakeMediaRecorder[] = [];
let getUserMedia: ReturnType<typeof vi.fn>;

function fakeTrack(kind: "video" | "audio"): MediaStreamTrack {
	return {
		kind,
		readyState: "live",
		stop: vi.fn(),
		applyConstraints: vi.fn(async () => undefined),
		getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }),
		onended: null,
	} as unknown as MediaStreamTrack;
}

class FakeMediaStream {
	private tracks: MediaStreamTrack[] = [];

	constructor(tracks: MediaStreamTrack[] = []) {
		this.tracks = [...tracks];
	}

	addTrack(track: MediaStreamTrack) {
		this.tracks.push(track);
	}

	getTracks() {
		return [...this.tracks];
	}

	getVideoTracks() {
		return this.tracks.filter((track) => track.kind === "video");
	}

	getAudioTracks() {
		return this.tracks.filter((track) => track.kind === "audio");
	}
}

class FakeMediaRecorder {
	static isTypeSupported = vi.fn(() => true);

	state: "inactive" | "recording" | "paused" = "inactive";
	ondataavailable: ((event: { data: Blob }) => void) | null = null;
	onstop: (() => void) | null = null;
	onerror: (() => void) | null = null;
	private listeners = new Map<string, Set<() => void>>();

	constructor(
		public stream: MediaStream,
		public options?: MediaRecorderOptions,
	) {
		recorders.push(this);
	}

	start() {
		this.state = "recording";
	}

	pause() {
		this.state = "paused";
	}

	resume() {
		this.state = "recording";
	}

	stop() {
		if (this.state === "inactive") return;
		this.state = "inactive";
		// A real recorder flushes its buffered chunks before the stop event.
		this.ondataavailable?.({ data: new Blob([new Uint8Array(4096)], { type: "video/webm" }) });
		this.onstop?.();
		for (const listener of this.listeners.get("stop") ?? []) listener();
	}

	addEventListener(type: string, listener: () => void) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)?.add(listener);
	}

	removeEventListener(type: string, listener: () => void) {
		this.listeners.get(type)?.delete(listener);
	}
}

function stubElectronAPI(overrides: Record<string, unknown> = {}) {
	api = {
		requestCameraAccess: vi.fn(async () => ({ success: true, granted: true })),
		getPlatform: vi.fn(() => "darwin"),
		getSelectedSource: vi.fn(async () => null),
		isNativeWindowsCaptureAvailable: vi.fn(async () => ({ success: true, available: true })),
		startNativeWindowsRecording: vi.fn(async () => ({ success: true, recordingId: 1 })),
		stopNativeWindowsRecording: vi.fn(async () => ({ success: true })),
		isNativeMacCaptureAvailable: vi.fn(async () => ({ success: true, available: true })),
		startNativeMacRecording: vi.fn(async () => ({ success: true, recordingId: 1 })),
		stopNativeMacRecording: vi.fn(async () => ({ success: true })),
		requestNativeMacCursorAccess: vi.fn(async () => ({ granted: true })),
		showCountdownOverlay: vi.fn(async () => true),
		setCountdownOverlayValue: vi.fn(async () => true),
		hideCountdownOverlay: vi.fn(async () => true),
		setRecordingState: vi.fn(async () => undefined),
		storeRecordedSession: vi.fn(async () => ({
			success: true,
			path: "/rec/camera.webm",
			session: { screenVideoPath: "/rec/camera.webm", createdAt: 1, recordingMode: "camera-only" },
		})),
		setCurrentRecordingSession: vi.fn(async () => undefined),
		setCurrentVideoPath: vi.fn(async () => undefined),
		switchToEditor: vi.fn(async () => undefined),
		hideCameraOverlay: vi.fn(),
		discardCursorTelemetry: vi.fn(),
		prepareCameraOverlay: vi.fn(async () => ({ shown: false, reason: "unsupported-platform" })),
	};
	window.electronAPI = { ...api, ...overrides } as unknown as ElectronAPI;
}

/** Runs every pending timer and microtask; `waitFor` polls on the faked timers. */
async function settle(ms = 0) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

async function startCameraOnlyRecording(view: RecorderView) {
	await act(async () => {
		view.result.current.setRecordingMode("camera-only");
		await view.result.current.setWebcamEnabled(true);
	});
	await act(async () => {
		view.result.current.toggleRecording();
	});
	await settle(3_500);
}

async function pressStop(view: RecorderView) {
	await act(async () => {
		view.result.current.toggleRecording();
	});
	await settle();
}

beforeEach(() => {
	vi.useFakeTimers();
	recorders = [];
	getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
		const stream = new MediaStream();
		if (constraints.video) stream.addTrack(fakeTrack("video"));
		if (constraints.audio) stream.addTrack(fakeTrack("audio"));
		return stream;
	});
	vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
	vi.stubGlobal("MediaStream", FakeMediaStream);
	Object.defineProperty(navigator, "mediaDevices", {
		value: { getUserMedia },
		configurable: true,
	});
	stubElectronAPI();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("useScreenRecorder camera-only recording", () => {
	it("rejects countdown and immediate starts with the camera off", async () => {
		const { result } = renderHook(() => useScreenRecorder());
		act(() => result.current.setRecordingMode("camera-only"));
		await act(async () => {
			result.current.toggleRecording();
			await result.current.startRecordingImmediately();
		});
		await settle(3500);
		expect(api.showCountdownOverlay).not.toHaveBeenCalled();
		expect(getUserMedia).not.toHaveBeenCalled();
		expect(recorders).toHaveLength(0);
	});

	it("does not reacquire a camera disabled during the countdown", async () => {
		const { result } = renderHook(() => useScreenRecorder());
		await act(async () => {
			result.current.setRecordingMode("camera-only");
			await result.current.setWebcamEnabled(true);
		});
		await act(async () => result.current.toggleRecording());
		expect(api.showCountdownOverlay).toHaveBeenCalled();
		await act(async () => {
			await result.current.setWebcamEnabled(false);
		});
		getUserMedia.mockClear();
		await settle(3500);
		expect(getUserMedia).not.toHaveBeenCalled();
		expect(recorders).toHaveLength(0);
	});

	it("drops a pending microphone stream if muted before capture starts", async () => {
		const { result } = renderHook(() => useScreenRecorder());
		await act(async () => {
			result.current.setRecordingMode("camera-only");
			await result.current.setWebcamEnabled(true);
			result.current.setMicrophoneEnabled(true);
		});
		const mic = fakeTrack("audio");
		let resolveMic!: (stream: MediaStream) => void;
		const pendingMic = new Promise<MediaStream>((resolve) => {
			resolveMic = resolve;
		});
		getUserMedia.mockReturnValueOnce(pendingMic);
		const start = result.current.startRecordingImmediately();
		act(() => result.current.setMicrophoneEnabled(false));
		await act(async () => {
			resolveMic(new MediaStream([mic]));
			await start;
		});
		expect(mic.stop).toHaveBeenCalled();
		expect(recorders[0].stream.getAudioTracks()).toHaveLength(0);
	});

	it("records the camera without touching any native screen helper", async () => {
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);

		expect(view.result.current.recording).toBe(true);
		expect(api.startNativeMacRecording).not.toHaveBeenCalled();
		expect(api.startNativeWindowsRecording).not.toHaveBeenCalled();
		expect(api.isNativeMacCaptureAvailable).not.toHaveBeenCalled();
		expect(api.isNativeWindowsCaptureAvailable).not.toHaveBeenCalled();
		// Nothing about this take reads the screen, so no source is resolved and
		// no Screen Recording / Accessibility prompt is raised.
		expect(api.getSelectedSource).not.toHaveBeenCalled();
		expect(api.requestNativeMacCursorAccess).not.toHaveBeenCalled();
	});

	it("records a single merged stream, with no separate webcam sidecar", async () => {
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);

		expect(recorders).toHaveLength(1);
		const stream = recorders[0].stream;
		expect(stream.getVideoTracks()).toHaveLength(1);
		expect(stream.getAudioTracks()).toHaveLength(0);
	});

	it("identifies the main video as a camera stream for background segmentation", async () => {
		const openRecordingStream = vi.fn(async () => ({ success: true }));
		stubElectronAPI({
			openRecordingStream,
			appendRecordingChunk: vi.fn(async () => ({ success: true })),
		});
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);
		expect(openRecordingStream).toHaveBeenCalledWith(
			expect.stringMatching(/^recording-\d+\.webm$/),
			"camera-only",
		);
	});

	it("never starts cursor telemetry for a camera-only take", async () => {
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);

		expect(api.setRecordingState).toHaveBeenCalledWith(
			true,
			expect.any(Number),
			undefined,
			"camera-only",
		);
	});

	it("stores the camera video as the main track and opens the editor", async () => {
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);
		await pressStop(view);

		expect(api.storeRecordedSession).toHaveBeenCalledTimes(1);
		const payload = api.storeRecordedSession.mock.calls[0][0];
		expect(payload.recordingMode).toBe("camera-only");
		// The camera IS the main track: no webcam sidecar, no cursor mode.
		expect(payload.webcam).toBeUndefined();
		expect(payload.cursorCaptureMode).toBeUndefined();
		expect(payload.screen.fileName).toMatch(/^recording-\d+\.webm$/);

		expect(api.setCurrentRecordingSession).toHaveBeenCalled();
		expect(api.switchToEditor).toHaveBeenCalled();
		// The 口播 stage has nothing left to preview once the editor takes over.
		expect(api.hideCameraOverlay).toHaveBeenCalled();
	});

	it("records a screen take under the default mode", async () => {
		api.getSelectedSource.mockResolvedValue({
			id: "screen:1:0",
			name: "Display 1",
			display_id: "1",
			thumbnail: "",
		});
		// "unsupported-platform" is the one reason that makes the hook fall back
		// to browser capture; "missing-helper" is treated as a hard failure.
		api.isNativeMacCaptureAvailable.mockResolvedValue({
			success: false,
			available: false,
			reason: "unsupported-platform",
		});
		Object.defineProperty(navigator, "mediaDevices", {
			value: {
				getUserMedia,
				getDisplayMedia: vi.fn(async () => {
					const stream = new MediaStream();
					stream.addTrack(fakeTrack("video"));
					return stream;
				}),
			},
			configurable: true,
		});

		const view = renderHook(() => useScreenRecorder());
		await act(async () => {
			view.result.current.toggleRecording();
		});
		await settle(3_500);
		await pressStop(view);

		const payload = api.storeRecordedSession.mock.calls[0]?.[0];
		expect(payload?.recordingMode).toBeUndefined();
		expect(payload?.cursorCaptureMode).toBe("editable-overlay");
	});

	it("supports pausing and resuming a camera-only take", async () => {
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);

		expect(view.result.current.canPauseRecording).toBe(true);
		await act(async () => {
			view.result.current.togglePaused();
		});
		expect(view.result.current.paused).toBe(true);
		expect(recorders[0].state).toBe("paused");

		await act(async () => {
			view.result.current.togglePaused();
		});
		expect(view.result.current.paused).toBe(false);
		expect(recorders[0].state).toBe("recording");
	});

	it("discards a cancelled camera-only take without storing or opening the editor", async () => {
		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);

		await act(async () => {
			view.result.current.cancelRecording();
		});
		await settle();

		expect(view.result.current.recording).toBe(false);
		expect(api.storeRecordedSession).not.toHaveBeenCalled();
		expect(api.switchToEditor).not.toHaveBeenCalled();
	});

	it("surfaces a camera failure instead of leaving the HUD recording", async () => {
		getUserMedia.mockRejectedValue(new Error("Camera is in use by another app"));

		const view = renderHook(() => useScreenRecorder());
		await startCameraOnlyRecording(view);

		expect(view.result.current.recording).toBe(false);
		expect(api.storeRecordedSession).not.toHaveBeenCalled();
	});
});

describe("acquireCameraOnlyStream", () => {
	it("walks down the preference list instead of failing on the first refusal", async () => {
		const attempts: MediaStreamConstraints[] = [];
		getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
			attempts.push(constraints);
			// Refuse 1080p60 and 1080p30, accept the 720p step.
			if (attempts.length <= 2) throw new DOMException("Overconstrained", "OverconstrainedError");
			const stream = new FakeMediaStream([fakeTrack("video")]);
			return stream as unknown as MediaStream;
		});

		const stream = await acquireCameraOnlyStream("cam-a");

		expect(stream.getVideoTracks()).toHaveLength(1);
		expect(attempts).toHaveLength(3);
		// The chosen device stays pinned while constraints are still being tried.
		expect(attempts[0].video).toMatchObject({ deviceId: { exact: "cam-a" } });
		expect(attempts[2].video).toMatchObject({
			deviceId: { exact: "cam-a" },
			width: { ideal: 1280 },
		});
	});

	it("drops the device pin on the last attempt so an unplugged camera can fall back", async () => {
		const attempts: MediaStreamConstraints[] = [];
		getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) => {
			attempts.push(constraints);
			if (attempts.length < 4) throw new DOMException("Not found", "NotFoundError");
			return new FakeMediaStream([fakeTrack("video")]) as unknown as MediaStream;
		});

		await acquireCameraOnlyStream("cam-gone");

		expect(attempts).toHaveLength(4);
		expect(attempts[3].video).not.toHaveProperty("deviceId");
	});

	it("rethrows the last error when nothing can be acquired", async () => {
		getUserMedia.mockRejectedValue(new Error("No camera at all"));

		await expect(acquireCameraOnlyStream("cam-a")).rejects.toThrow("No camera at all");
	});
});
