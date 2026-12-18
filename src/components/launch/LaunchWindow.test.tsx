// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import {
	HUD_BAR_BOTTOM,
	HUD_COLLAPSED_WINDOW_HEIGHT,
	HUD_COLLAPSED_WINDOW_WIDTH,
	HUD_COMPACT_EDGE_SLACK,
	HUD_POPOVER_GAP,
} from "./hudGeometry";
import { LaunchWindow } from "./LaunchWindow";

type SelectedSourceChangedListener = Parameters<
	Window["electronAPI"]["onSelectedSourceChanged"]
>[0];

const platformState = vi.hoisted(() => ({ value: "darwin" }));
const resizeCallbacks = vi.hoisted(() => [] as Array<ResizeObserverCallback>);

class StubResizeObserver {
	observe() {
		return undefined;
	}
	unobserve() {
		return undefined;
	}
	disconnect() {
		return undefined;
	}
}

class CapturingResizeObserver extends StubResizeObserver {
	constructor(callback: ResizeObserverCallback) {
		super();
		resizeCallbacks.push(callback);
	}
}

const recorderState = vi.hoisted(() => ({
	value: {
		recording: false,
		paused: false,
		saving: false,
		elapsedSeconds: 0,
		toggleRecording: vi.fn(),
		togglePaused: vi.fn(),
		canPauseRecording: false,
		restartRecording: vi.fn(),
		cancelRecording: vi.fn(),
		microphoneEnabled: false,
		setMicrophoneEnabled: vi.fn(),
		microphoneDeviceId: undefined,
		setMicrophoneDeviceId: vi.fn(),
		setMicrophoneDeviceName: vi.fn(),
		webcamEnabled: false,
		setWebcamEnabled: vi.fn(async (_enabled: boolean) => true),
		webcamDeviceId: undefined,
		setWebcamDeviceId: vi.fn(),
		setWebcamDeviceName: vi.fn(),
		systemAudioEnabled: false,
		setSystemAudioEnabled: vi.fn(),
		cursorCaptureMode: "editable-overlay",
		setCursorCaptureMode: vi.fn(),
		recordingMode: "screen",
		setRecordingMode: vi.fn(),
		captureArea: null,
		setCaptureArea: vi.fn(),
		softwareEncoderFallbackNoticeVisible: false,
		dismissSoftwareEncoderFallbackNotice: vi.fn(),
	},
}));

let selectedSourceChangedListeners: SelectedSourceChangedListener[] = [];
let sourceSelectorClosedListeners: Array<() => void> = [];

vi.mock("../../hooks/useScreenRecorder", () => ({
	useScreenRecorder: () => recorderState.value,
}));

const micDevicesState = vi.hoisted(() => ({
	value: [] as Array<{ deviceId: string; label: string; groupId: string }>,
}));

const cameraDevicesState = vi.hoisted(() => ({
	value: [] as Array<{ deviceId: string; label: string; groupId: string }>,
}));

const nativeInputMenuResultState = vi.hoisted(() => ({
	value: null as import("../../lib/hudNativeMenu").HudNativeInputMenuResult,
}));
const nativeSettingsMenuResultState = vi.hoisted(() => ({
	value: null as import("../../lib/hudNativeMenu").HudNativeSettingsMenuResult,
}));

vi.mock("../../hooks/useMicrophoneDevices", () => ({
	useMicrophoneDevices: () => ({
		devices: micDevicesState.value,
		selectedDeviceId: "default",
		setSelectedDeviceId: vi.fn(),
		isLoading: false,
	}),
}));

vi.mock("../../hooks/useCameraDevices", () => ({
	useCameraDevices: () => ({
		devices: cameraDevicesState.value,
		selectedDeviceId: cameraDevicesState.value[0]?.deviceId ?? "",
		setSelectedDeviceId: vi.fn(),
		isLoading: false,
		error: null,
	}),
}));

vi.mock("../../hooks/useAudioLevelMeter", () => ({
	useAudioLevelMeter: () => ({ level: 0 }),
}));

vi.mock("../../hooks/useCameraPreviewStream", () => ({
	useCameraPreviewStream: () => ({ stream: null, error: null }),
}));

const cameraAccessState = vi.hoisted(() => ({
	result: { success: true, granted: true, status: "granted" } as {
		success: boolean;
		granted: boolean;
		status: string;
	},
	shouldThrow: false,
}));

vi.mock("../../lib/requestCameraAccess", () => ({
	requestCameraAccess: vi.fn(async () => {
		if (cameraAccessState.shouldThrow) throw new Error("probe failed");
		return cameraAccessState.result;
	}),
}));

vi.mock("@/native", () => ({
	nativeBridgeClient: {
		system: {
			getPlatform: vi.fn(async () => platformState.value),
		},
	},
}));

const i18nState = vi.hoisted(() => ({
	value: {
		locale: "en",
		setLocale: vi.fn(),
		systemLocaleSuggestion: null as string | null,
		acceptSystemLocaleSuggestion: vi.fn(),
		dismissSystemLocaleSuggestion: vi.fn(),
		resolveSystemLocaleSuggestion: vi.fn(),
	},
}));

vi.mock("@/i18n/loader", () => ({
	getAvailableLocales: () => ["en"],
	getLocaleName: () => "English",
}));

vi.mock("@/contexts/I18nContext", () => ({
	useI18n: () => i18nState.value,
	useScopedT: () => (key: string) => {
		const translations: Record<string, string> = {
			"sourceSelector.defaultSourceName": "Screen",
			"recording.selectSource": "Please select a source to record",
			"recording.systemPicker": "Your system will ask what to share",
			"recording.inProgress": "Recording",
			"rec.startRecording": "Start recording",
			"actions.stopRecording": "Stop Recording",
			"tooltips.useVerticalTray": "Use vertical tray",
			"tooltips.useHorizontalTray": "Use horizontal tray",
			"audio.enableSystemAudio": "Enable system audio",
			"audio.disableSystemAudio": "Disable system audio",
			"audio.enableMicrophone": "Enable microphone",
			"audio.disableMicrophone": "Disable microphone",
			"audio.defaultMicrophone": "Default Microphone",
			"webcam.enableWebcam": "Enable webcam",
			"webcam.disableWebcam": "Disable webcam",
			"webcam.defaultCamera": "Default Camera",
			"webcam.searching": "Searching...",
			"webcam.noneFound": "No camera found",
			"webcam.unavailable": "Camera unavailable",
			"deviceSettings.title": "Device settings",
			"deviceSettings.done": "Done",
			"deviceSettings.micLevel": "Input level",
			"deviceSettings.micHint": "Speak to check your microphone",
			"deviceSettings.noMicrophones": "No microphone found",
			"deviceSettings.preview": "Preview",
			"deviceSettings.previewUnavailable": "Preview unavailable",
			"audio.inputDevice": "Input device",
			"webcam.cameraDevice": "Camera device",
			"cursor.useEditableCursor": "Use editable cursor",
			"cursor.useSystemCursor": "Use system cursor",
			"tooltips.openStudio": "Open Studio",
			"tooltips.hideHUD": "Hide HUD",
			"tooltips.closeApp": "Close App",
			language: "Language",
			"systemLanguagePrompt.title": "Use your system language?",
			"systemLanguagePrompt.description":
				"We detected English as your system language. Do you want to switch ZakiStudio to English?",
			"systemLanguagePrompt.keepDefault": "Keep current language",
			"systemLanguagePrompt.switch": "Switch to English",
			"softwareEncoderFallback.title": "Switched to software encoding",
			"softwareEncoderFallback.description":
				"The default GPU encoder failed to start, so ZakiStudio fell back to software H.264 encoding. Recording should continue as normal, but CPU usage may be higher.",
			"softwareEncoderFallback.dismiss": "Got it",
			"softwareEncoderFallback.dontShowAgain": "Don't show again",
		};
		return translations[key] ?? key;
	},
}));

function renderLaunchWindow() {
	return render(
		<TooltipProvider>
			<LaunchWindow />
		</TooltipProvider>,
	);
}

function stubElectronAPI(getSelectedSource: Window["electronAPI"]["getSelectedSource"]) {
	window.electronAPI = {
		...window.electronAPI,
		getSelectedSource,
		openSourceSelector: vi.fn(async () => ({ opened: true })),
		requestScreenAccess: vi.fn(async () => ({
			success: true,
			granted: true,
			status: "granted",
		})),
		openCameraSettings: vi.fn(async () => ({ success: true })),
		// Follows the platform under test. Pinned to "darwin" before, which was
		// invisible while only `nativeBridgeClient` was consulted for it — and
		// silently wrong the moment anything read the platform through here.
		getPlatform: vi.fn(() => platformState.value),
		setHudOverlaySize: vi.fn(),
		setHudOverlayIgnoreMouseEvents: vi.fn(),
		beginHudOverlayDrag: vi.fn(),
		dragHudOverlayTo: vi.fn(),
		endHudOverlayDrag: vi.fn(),
		hudOverlayHide: vi.fn(),
		hudOverlayClose: vi.fn(),
		showHudNativeInputMenu: vi.fn(async () => nativeInputMenuResultState.value),
		showHudNativeSettingsMenu: vi.fn(async () => nativeSettingsMenuResultState.value),
		openAreaSelector: vi.fn(async () => null),
		getSources: vi.fn(async () => []),
		selectSource: vi.fn(async (source) => source),
		openNotes: vi.fn(),
		switchToEditor: vi.fn(async () => undefined),
		onSelectedSourceChanged: vi.fn((callback) => {
			selectedSourceChangedListeners.push(callback);
			return () => {
				selectedSourceChangedListeners = selectedSourceChangedListeners.filter(
					(listener) => listener !== callback,
				);
			};
		}),
		onSourceSelectorClosed: vi.fn((callback) => {
			sourceSelectorClosedListeners.push(callback);
			return () => {
				sourceSelectorClosedListeners = sourceSelectorClosedListeners.filter(
					(listener) => listener !== callback,
				);
			};
		}),
	} as typeof window.electronAPI;
}

const displayOneSource = {
	id: "screen:1:0",
	name: "Display 1",
	display_id: "1",
	thumbnail: null,
	appIcon: null,
} satisfies ProcessedDesktopSource;

async function waitForSourceSelectionSubscription() {
	await waitFor(() => {
		expect(selectedSourceChangedListeners.length).toBeGreaterThan(0);
	});
}

function emitSelectedSourceChanged(source: ProcessedDesktopSource) {
	act(() => {
		selectedSourceChangedListeners.forEach((listener) => listener(source));
	});
}

function emitSourceSelectorClosed() {
	act(() => {
		sourceSelectorClosedListeners.forEach((listener) => listener());
	});
}

function resetLaunchMocks() {
	vi.stubGlobal("ResizeObserver", StubResizeObserver);
	recorderState.value.toggleRecording.mockClear();
	recorderState.value.softwareEncoderFallbackNoticeVisible = false;
	recorderState.value.dismissSoftwareEncoderFallbackNotice.mockClear();
	recorderState.value.recording = false;
	recorderState.value.microphoneEnabled = false;
	recorderState.value.setMicrophoneEnabled.mockClear();
	recorderState.value.setMicrophoneDeviceId.mockClear();
	recorderState.value.webcamEnabled = false;
	recorderState.value.setWebcamEnabled.mockClear();
	recorderState.value.systemAudioEnabled = false;
	recorderState.value.setSystemAudioEnabled.mockClear();
	recorderState.value.setCursorCaptureMode.mockClear();
	// The recorder hook is stubbed with a plain object, so the mode setter has to
	// write through to it for a re-render to observe the switch.
	recorderState.value.recordingMode = "screen";
	recorderState.value.setRecordingMode = vi.fn((mode: "screen" | "camera-only") => {
		recorderState.value.recordingMode = mode;
	});
	recorderState.value.setCaptureArea.mockClear();
	micDevicesState.value = [];
	cameraDevicesState.value = [];
	cameraAccessState.result = { success: true, granted: true, status: "granted" };
	cameraAccessState.shouldThrow = false;
	nativeInputMenuResultState.value = null;
	nativeSettingsMenuResultState.value = null;
	selectedSourceChangedListeners = [];
	sourceSelectorClosedListeners = [];
	i18nState.value.systemLocaleSuggestion = null;
	i18nState.value.acceptSystemLocaleSuggestion.mockClear();
	i18nState.value.dismissSystemLocaleSuggestion.mockClear();
	i18nState.value.resolveSystemLocaleSuggestion.mockClear();
	stubElectronAPI(vi.fn(async () => null));
}

describe("LaunchWindow source-driven recording", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("renders a primary record button that opens the picker when no source is selected", async () => {
		renderLaunchWindow();

		const recordBtn = await screen.findByTestId("launch-record-button");
		expect(recordBtn).toBeEnabled();
		fireEvent.click(recordBtn);

		await waitFor(() => {
			expect(window.electronAPI.openSourceSelector).toHaveBeenCalledTimes(1);
		});
	});

	it("opens the screen picker from the screen source button", async () => {
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-source-selector-button"));

		await waitFor(() => {
			expect(window.electronAPI.openSourceSelector).toHaveBeenCalledTimes(1);
		});
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});

	it("defaults to selecting the primary screen on mount when available", async () => {
		vi.mocked(window.electronAPI.getSources).mockResolvedValue([displayOneSource]);
		renderLaunchWindow();

		const screenBtn = await screen.findByTestId("launch-source-selector-button");
		await waitFor(() => {
			expect(window.electronAPI.selectSource).toHaveBeenCalledWith(displayOneSource);
			expect(screenBtn).toHaveAttribute("aria-pressed", "true");
		});
		expect(window.electronAPI.openSourceSelector).not.toHaveBeenCalled();
	});

	it("selects the sole screen directly without opening the picker when only one display exists", async () => {
		vi.mocked(window.electronAPI.getSources).mockResolvedValue([displayOneSource]);
		renderLaunchWindow();

		const screenBtn = await screen.findByTestId("launch-source-selector-button");
		await waitFor(() => {
			expect(screenBtn).toHaveAttribute("aria-pressed", "true");
		});
		vi.mocked(window.electronAPI.selectSource).mockClear();

		fireEvent.click(screenBtn);

		await waitFor(() => {
			expect(window.electronAPI.selectSource).toHaveBeenCalledWith(displayOneSource);
		});
		expect(window.electronAPI.openSourceSelector).not.toHaveBeenCalled();
	});

	it("opens the screens picker when multiple displays exist", async () => {
		const displayTwoSource = {
			id: "screen:2:0",
			name: "Display 2",
			display_id: "2",
			thumbnail: null,
			appIcon: null,
		};
		vi.mocked(window.electronAPI.getSources).mockResolvedValue([
			displayOneSource,
			displayTwoSource,
		]);
		renderLaunchWindow();

		const screenBtn = await screen.findByTestId("launch-source-selector-button");
		fireEvent.click(screenBtn);

		await waitFor(() => {
			expect(window.electronAPI.openSourceSelector).toHaveBeenCalledWith("screen");
		});
	});

	it("highlights the selected mode after source selection and waits for the record button", async () => {
		renderLaunchWindow();
		await waitForSourceSelectionSubscription();

		const screenBtn = await screen.findByTestId("launch-source-selector-button");
		fireEvent.click(screenBtn);
		emitSelectedSourceChanged(displayOneSource);

		await waitFor(() => {
			expect(screenBtn).toHaveAttribute("aria-pressed", "true");
		});
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId("launch-record-button"));
		expect(recorderState.value.toggleRecording).toHaveBeenCalledTimes(1);
	});

	it("does not record after manual source selection", async () => {
		renderLaunchWindow();
		await waitForSourceSelectionSubscription();

		emitSelectedSourceChanged(displayOneSource);

		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});

	it("clears record-after-selection intent when the source picker closes without a selection", async () => {
		renderLaunchWindow();
		await waitForSourceSelectionSubscription();

		fireEvent.click(await screen.findByTestId("launch-source-selector-button"));
		emitSourceSelectorClosed();
		emitSelectedSourceChanged(displayOneSource);

		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});

	it("clears record-after-selection intent when opening the source picker fails", async () => {
		window.electronAPI.openSourceSelector = vi.fn(async () => {
			throw new Error("source selector failed");
		});

		renderLaunchWindow();
		await waitForSourceSelectionSubscription();

		fireEvent.click(await screen.findByTestId("launch-source-selector-button"));

		await waitFor(() => {
			expect(window.electronAPI.openSourceSelector).toHaveBeenCalledTimes(1);
		});

		await act(async () => {
			await Promise.resolve();
		});

		emitSelectedSourceChanged(displayOneSource);

		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});

	it("handles selected source polling failures", async () => {
		const error = new Error("selected source unavailable");
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		stubElectronAPI(
			vi.fn(async () => {
				throw error;
			}),
		);

		renderLaunchWindow();

		await waitFor(() => {
			expect(warnSpy).toHaveBeenCalledWith("Failed to refresh selected source:", error);
		});

		warnSpy.mockRestore();
	});

	it("does not auto-record when a source was previously selected until user clicks record", async () => {
		stubElectronAPI(vi.fn(async () => displayOneSource));

		renderLaunchWindow();

		expect(await screen.findByTestId("launch-source-selector-button")).toBeInTheDocument();
		expect(await screen.findByTestId("launch-record-button")).toBeEnabled();
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
		expect(window.electronAPI.openSourceSelector).not.toHaveBeenCalled();
	});

	it("keeps the HUD interactive on Linux so the drag handle can receive pointer events", async () => {
		platformState.value = "linux";

		renderLaunchWindow();

		await waitFor(() => {
			expect(window.electronAPI.setHudOverlayIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
		});
	});
});

/** jsdom reports zero layout, so fake a rendered box for the elements we measure. */
function stubBox(element: HTMLElement, width: number, height: number) {
	vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
		top: 0,
		left: 0,
		right: width,
		bottom: height,
		width,
		height,
		x: 0,
		y: 0,
		toJSON: () => ({}),
	});
	Object.defineProperty(element, "scrollWidth", { value: width, configurable: true });
	Object.defineProperty(element, "scrollHeight", { value: height, configurable: true });
}

async function flushResizeObservers() {
	await act(async () => {
		for (const callback of resizeCallbacks) {
			callback([], {} as ResizeObserver);
		}
	});
}

function lastRequestedHudSize(): [number, number] {
	const sizeMock = window.electronAPI.setHudOverlaySize as unknown as {
		mock: { calls: Array<[number, number]> };
	};
	return sizeMock.mock.calls[sizeMock.mock.calls.length - 1];
}

describe("LaunchWindow overlay sizing", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
		resizeCallbacks.length = 0;
		vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("fits the native overlay to the visible toolbar while popovers are closed", async () => {
		renderLaunchWindow();

		const bar = (await screen.findByTestId("hud-drag-handle")).closest(
			"[data-tray-layout]",
		) as HTMLElement;
		stubBox(bar, 400, 56);
		await flushResizeObservers();

		await waitFor(() => {
			expect(window.electronAPI.setHudOverlaySize).toHaveBeenCalled();
		});

		expect(lastRequestedHudSize()).toEqual([
			400 + HUD_COMPACT_EDGE_SLACK * 2,
			HUD_BAR_BOTTOM + 56 + HUD_COMPACT_EDGE_SLACK,
		]);
	});

	it("shrinks the native overlay to the stop button while recording", async () => {
		recorderState.value.recording = true;

		renderLaunchWindow();

		await screen.findByTestId("hud-collapsed-recording-button");
		await waitFor(() => {
			expect(lastRequestedHudSize()).toEqual([
				HUD_COLLAPSED_WINDOW_WIDTH,
				HUD_COLLAPSED_WINDOW_HEIGHT,
			]);
		});
	});

	it("reclaims the overlay once the content drops well below what was granted", async () => {
		renderLaunchWindow();

		const bar = (await screen.findByTestId("hud-drag-handle")).closest(
			"[data-tray-layout]",
		) as HTMLElement;
		// A bogus oversized reading (e.g. an unstyled first paint in dev) must not
		// leave the overlay permanently inflated.
		stubBox(bar, 1400, 700);
		await flushResizeObservers();
		const [inflatedWidth, inflatedHeight] = lastRequestedHudSize();

		stubBox(bar, 400, 56);
		await flushResizeObservers();

		const [width, height] = lastRequestedHudSize();
		expect(width).toBeLessThan(inflatedWidth);
		expect(height).toBeLessThan(inflatedHeight);
	});

	it("grows the HUD overlay tall enough to fit the system language prompt", async () => {
		i18nState.value.systemLocaleSuggestion = "zh-CN";

		renderLaunchWindow();

		expect(await screen.findByText("Use your system language?")).toBeInTheDocument();

		const bar = (await screen.findByTestId("hud-drag-handle")).closest(
			"[data-tray-layout]",
		) as HTMLElement;
		stubBox(bar, 400, 56);
		const noticeHeight = 130;
		stubBox(screen.getByTestId("hud-notice-column"), 360, noticeHeight);
		await flushResizeObservers();

		await waitFor(() => {
			expect(window.electronAPI.setHudOverlaySize).toHaveBeenCalled();
		});

		const [, height] = lastRequestedHudSize();
		// Only the painted bar and notice are part of the native hit-test region.
		expect(height).toBe(
			HUD_BAR_BOTTOM + 56 + HUD_POPOVER_GAP + noticeHeight + HUD_COMPACT_EDGE_SLACK,
		);
	});
});

describe("LaunchWindow device buttons", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("toggles the microphone directly on main click and opens picker from the chevron", async () => {
		micDevicesState.value = [{ deviceId: "mic-a", label: "Mic A", groupId: "g" }];
		nativeInputMenuResultState.value = { action: "select", id: "mic-a" };
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-microphone-button"));
		expect(recorderState.value.setMicrophoneEnabled).toHaveBeenCalledWith(true);
		expect(window.electronAPI.showHudNativeInputMenu).not.toHaveBeenCalled();

		fireEvent.click(await screen.findByTestId("launch-microphone-menu-button"));

		await waitFor(() => {
			expect(window.electronAPI.showHudNativeInputMenu).toHaveBeenCalled();
			expect(recorderState.value.setMicrophoneDeviceId).toHaveBeenCalledWith("mic-a");
		});
	});

	it("offers an explicit option to stop recording the microphone from its picker", async () => {
		recorderState.value.microphoneEnabled = true;
		micDevicesState.value = [{ deviceId: "mic-a", label: "Mic A", groupId: "g" }];
		nativeInputMenuResultState.value = { action: "disable" };

		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-microphone-menu-button"));

		await waitFor(() => {
			expect(recorderState.value.setMicrophoneEnabled).toHaveBeenCalledWith(false);
		});
	});

	it("toggles the camera directly on main click and opens picker from the chevron", async () => {
		cameraDevicesState.value = [{ deviceId: "cam-a", label: "Camera A", groupId: "g" }];
		nativeInputMenuResultState.value = { action: "select", id: "cam-a" };
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-webcam-button"));
		expect(recorderState.value.setWebcamEnabled).toHaveBeenCalledWith(true);
		expect(window.electronAPI.showHudNativeInputMenu).not.toHaveBeenCalled();

		fireEvent.click(await screen.findByTestId("launch-webcam-menu-button"));

		await waitFor(() => {
			expect(window.electronAPI.showHudNativeInputMenu).toHaveBeenCalled();
		});
		expect(recorderState.value.setWebcamDeviceId).toHaveBeenCalledWith("cam-a");
	});

	it("offers an explicit option to stop recording the camera from its picker", async () => {
		recorderState.value.webcamEnabled = true;
		nativeInputMenuResultState.value = { action: "disable" };

		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-webcam-menu-button"));

		await waitFor(() => {
			expect(recorderState.value.setWebcamEnabled).toHaveBeenCalledWith(false);
		});
	});

	it("toggles system audio directly on click without opening a native menu", async () => {
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-system-audio-button"));

		expect(recorderState.value.setSystemAudioEnabled).toHaveBeenCalledWith(true);
		expect(window.electronAPI.showHudNativeInputMenu).not.toHaveBeenCalled();
	});
});

describe("LaunchWindow area capture", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("selects the matching display and stores the crop rectangle", async () => {
		const selection = {
			displayId: 1,
			rect: { x: 120, y: 80, width: 1280, height: 720 },
		};
		vi.mocked(window.electronAPI.openAreaSelector).mockResolvedValue(selection);
		vi.mocked(window.electronAPI.getSources).mockResolvedValue([displayOneSource]);
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-area-source-button"));

		await waitFor(() => {
			expect(recorderState.value.setCaptureArea).toHaveBeenCalledWith(selection);
			expect(window.electronAPI.selectSource).toHaveBeenCalledWith(displayOneSource);
			expect(screen.getByTestId("launch-area-source-button")).toHaveAttribute(
				"aria-pressed",
				"true",
			);
		});
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});
});

describe("LaunchWindow native settings menu", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		localStorage.clear();
		resetLaunchMocks();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("opens the operating system menu from the combined gear button", async () => {
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-action-menu-button"));

		await waitFor(() => {
			expect(window.electronAPI.showHudNativeSettingsMenu).toHaveBeenCalledTimes(1);
		});
		expect(screen.queryByTestId("hud-device-settings")).not.toBeInTheDocument();
		expect(screen.queryByTestId("hud-action-menu")).not.toBeInTheDocument();
	});

	it("applies a native menu cursor choice", async () => {
		nativeSettingsMenuResultState.value = { action: "cursor", mode: "system" };
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-action-menu-button"));

		await waitFor(() => {
			expect(recorderState.value.setCursorCaptureMode).toHaveBeenCalledWith("system");
		});
	});

	it("is unavailable while recording, when devices can't be changed anyway", async () => {
		recorderState.value.recording = true;

		renderLaunchWindow();

		expect(await screen.findByTestId("hud-collapsed-recording-button")).toHaveAccessibleName(
			"Stop Recording",
		);
		expect(screen.queryByTestId("launch-action-menu-button")).not.toBeInTheDocument();
	});
});

describe("LaunchWindow HUD drag", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
		resizeCallbacks.length = 0;
		vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
		// jsdom doesn't implement the Pointer Capture API; stub it so the drag handlers
		// (which call set/has/releasePointerCapture) don't throw.
		HTMLElement.prototype.setPointerCapture = vi.fn();
		HTMLElement.prototype.hasPointerCapture = vi.fn(() => true);
		HTMLElement.prototype.releasePointerCapture = vi.fn();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("sends the pointer's total travel, not per-frame deltas", async () => {
		renderLaunchWindow();

		const dragHandle = await screen.findByTestId("hud-drag-handle");

		fireEvent.pointerDown(dragHandle, { screenX: 100, screenY: 100 });
		expect(window.electronAPI.beginHudOverlayDrag).toHaveBeenCalledTimes(1);

		fireEvent.pointerMove(dragHandle, { screenX: 140, screenY: 130 });
		fireEvent.pointerMove(dragHandle, { screenX: 150, screenY: 140 });

		// Absolute offsets from the drag origin: the main process applies them to the
		// position it pinned at pointerdown, so nothing accumulates or drifts.
		expect(window.electronAPI.dragHudOverlayTo).toHaveBeenNthCalledWith(1, 40, 30);
		expect(window.electronAPI.dragHudOverlayTo).toHaveBeenNthCalledWith(2, 50, 40);

		fireEvent.pointerUp(dragHandle, { screenX: 150, screenY: 140 });
		expect(window.electronAPI.endHudOverlayDrag).toHaveBeenCalledTimes(1);
	});

	it("suppresses ResizeObserver-driven measurement while dragging, and measures once on release", async () => {
		renderLaunchWindow();

		const dragHandle = await screen.findByTestId("hud-drag-handle");

		// A bar wide enough that it genuinely outgrows the reserved window width, so a
		// measurement would produce a `setHudOverlaySize` call if it weren't suppressed.
		const bar = dragHandle.closest("[data-tray-layout]") as HTMLElement;
		stubBox(bar, 900, 56);

		const sizeMock = window.electronAPI.setHudOverlaySize as unknown as {
			mockClear: () => void;
		};
		sizeMock.mockClear();

		fireEvent.pointerDown(dragHandle, { screenX: 100, screenY: 100 });

		await flushResizeObservers();
		expect(window.electronAPI.setHudOverlaySize).not.toHaveBeenCalled();

		fireEvent.pointerMove(dragHandle, { screenX: 140, screenY: 130 });
		fireEvent.pointerUp(dragHandle, { screenX: 140, screenY: 130 });

		// Content is re-measured once the drag ends, so a real size change made mid-drag
		// still gets picked up promptly.
		await waitFor(() => {
			expect(window.electronAPI.setHudOverlaySize).toHaveBeenCalled();
		});
	});
});

describe("LaunchWindow software encoder fallback notice", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("stays hidden while the recorder reports no fallback", () => {
		renderLaunchWindow();

		expect(screen.queryByText("Switched to software encoding")).not.toBeInTheDocument();
	});

	it("shows the notice when the recorder reports a software fallback", async () => {
		recorderState.value.softwareEncoderFallbackNoticeVisible = true;

		renderLaunchWindow();

		expect(await screen.findByText("Switched to software encoding")).toBeInTheDocument();
		expect(screen.getByText(/fell back to software H\.264 encoding/)).toBeInTheDocument();
	});

	it("dismisses the notice without persisting when Got it is clicked", async () => {
		recorderState.value.softwareEncoderFallbackNoticeVisible = true;

		renderLaunchWindow();

		fireEvent.click(await screen.findByRole("button", { name: "Got it" }));

		expect(recorderState.value.dismissSoftwareEncoderFallbackNotice).toHaveBeenCalledTimes(1);
		expect(recorderState.value.dismissSoftwareEncoderFallbackNotice).toHaveBeenCalledWith();
	});

	it("persists the suppression when Don't show again is clicked", async () => {
		recorderState.value.softwareEncoderFallbackNoticeVisible = true;

		renderLaunchWindow();

		fireEvent.click(await screen.findByRole("button", { name: "Don't show again" }));

		expect(recorderState.value.dismissSoftwareEncoderFallbackNotice).toHaveBeenCalledTimes(1);
		expect(recorderState.value.dismissSoftwareEncoderFallbackNotice).toHaveBeenCalledWith(true);
	});
});

describe("LaunchWindow camera-only mode", () => {
	beforeEach(() => {
		platformState.value = "darwin";
		resetLaunchMocks();
		cameraDevicesState.value = [{ deviceId: "cam-a", label: "Camera A", groupId: "g" }];
		recorderState.value.setWebcamEnabled.mockImplementation(async (enabled) => {
			recorderState.value.webcamEnabled = enabled;
			return true;
		});
		recorderState.value.setMicrophoneEnabled.mockImplementation((enabled: boolean) => {
			recorderState.value.microphoneEnabled = enabled;
		});
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	async function enterCameraOnly() {
		const result = renderLaunchWindow();
		fireEvent.click(await screen.findByTestId("launch-camera-source-button"));
		await waitFor(() => {
			expect(recorderState.value.setRecordingMode).toHaveBeenCalledWith("camera-only");
		});
		// The recorder hook is stubbed with a plain object, so the mode switch only
		// reaches the component on the next render.
		result.rerender(
			<TooltipProvider>
				<LaunchWindow />
			</TooltipProvider>,
		);
		return result;
	}

	it("enters camera-only without a source picker or a screen-access prompt", async () => {
		await enterCameraOnly();

		expect(window.electronAPI.openSourceSelector).not.toHaveBeenCalled();
		expect(window.electronAPI.openAreaSelector).not.toHaveBeenCalled();
		expect(window.electronAPI.requestScreenAccess).not.toHaveBeenCalled();
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});

	it("does not touch the camera settings when permission is already granted", async () => {
		await enterCameraOnly();

		expect(window.electronAPI.openCameraSettings).not.toHaveBeenCalled();
	});

	it("sends the user to the system camera settings when permission is denied", async () => {
		cameraAccessState.result = { success: true, granted: false, status: "denied" };
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-camera-source-button"));

		await waitFor(() => {
			expect(window.electronAPI.openCameraSettings).toHaveBeenCalledTimes(1);
		});
		// Entering the mode with a dead preview would only produce a black stage and
		// a record button that cannot work, so nothing else may change.
		expect(recorderState.value.setRecordingMode).not.toHaveBeenCalled();
		expect(recorderState.value.setWebcamEnabled).not.toHaveBeenCalled();
		expect(recorderState.value.setSystemAudioEnabled).not.toHaveBeenCalled();
	});

	it("sends the user to the system camera settings when the permission probe throws", async () => {
		cameraAccessState.shouldThrow = true;
		renderLaunchWindow();

		fireEvent.click(await screen.findByTestId("launch-camera-source-button"));

		await waitFor(() => {
			expect(window.electronAPI.openCameraSettings).toHaveBeenCalledTimes(1);
		});
		expect(recorderState.value.setRecordingMode).not.toHaveBeenCalled();
	});

	it("still enters the mode after permission is granted", async () => {
		cameraAccessState.result = { success: true, granted: false, status: "denied" };
		const result = renderLaunchWindow();
		fireEvent.click(await screen.findByTestId("launch-camera-source-button"));
		await waitFor(() => {
			expect(window.electronAPI.openCameraSettings).toHaveBeenCalledTimes(1);
		});

		cameraAccessState.result = { success: true, granted: true, status: "granted" };
		fireEvent.click(screen.getByTestId("launch-camera-source-button"));

		await waitFor(() => {
			expect(recorderState.value.setRecordingMode).toHaveBeenCalledWith("camera-only");
		});
		result.rerender(
			<TooltipProvider>
				<LaunchWindow />
			</TooltipProvider>,
		);
		expect(screen.getByTestId("launch-system-audio-button")).toBeDisabled();
	});

	it("switches the camera on and system audio off on entry", async () => {
		await enterCameraOnly();

		expect(recorderState.value.setWebcamEnabled).toHaveBeenCalledWith(true);
		expect(recorderState.value.setSystemAudioEnabled).toHaveBeenCalledWith(false);
	});

	it("does not start recording from the camera mode button, and records from the primary record button", async () => {
		await enterCameraOnly();

		fireEvent.click(screen.getByTestId("launch-camera-source-button"));
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId("launch-record-button"));

		await waitFor(() => {
			expect(recorderState.value.toggleRecording).toHaveBeenCalledTimes(1);
		});
		expect(window.electronAPI.openSourceSelector).not.toHaveBeenCalled();
	});

	it("keeps the record button disabled when no camera is available in camera-only mode", async () => {
		cameraDevicesState.value = [];
		await enterCameraOnly();

		const recordButton = screen.getByTestId("launch-record-button");
		expect(recordButton).toBeDisabled();

		fireEvent.click(recordButton);
		expect(recorderState.value.toggleRecording).not.toHaveBeenCalled();
	});

	it("blocks recording when the camera is turned off even with a device present", async () => {
		const view = await enterCameraOnly();
		fireEvent.click(screen.getByTestId("launch-webcam-button"));
		view.rerender(
			<TooltipProvider>
				<LaunchWindow />
			</TooltipProvider>,
		);
		expect(screen.getByTestId("launch-record-button")).toBeDisabled();
	});

	it("keeps the microphone muted after the user turns it off", async () => {
		micDevicesState.value = [{ deviceId: "mic-a", label: "Mic A", groupId: "g" }];
		const view = await enterCameraOnly();
		view.rerender(
			<TooltipProvider>
				<LaunchWindow />
			</TooltipProvider>,
		);
		expect(recorderState.value.microphoneEnabled).toBe(true);
		fireEvent.click(screen.getByTestId("launch-microphone-button"));
		view.rerender(
			<TooltipProvider>
				<LaunchWindow />
			</TooltipProvider>,
		);
		expect(recorderState.value.microphoneEnabled).toBe(false);
	});

	it("locks the system-audio control while in camera-only", async () => {
		await enterCameraOnly();

		expect(screen.getByTestId("launch-system-audio-button")).toBeDisabled();
	});

	it("enables the microphone once a device is enumerated", async () => {
		micDevicesState.value = [{ deviceId: "mic-a", label: "Mic A", groupId: "g" }];

		await enterCameraOnly();

		await waitFor(() => {
			expect(recorderState.value.setMicrophoneEnabled).toHaveBeenCalledWith(true);
		});
	});

	it("restores the screen-mode device toggles when switching back", async () => {
		recorderState.value.systemAudioEnabled = true;
		recorderState.value.webcamEnabled = true;
		micDevicesState.value = [{ deviceId: "mic-a", label: "Mic A", groupId: "g" }];

		await enterCameraOnly();
		expect(recorderState.value.microphoneEnabled).toBe(true);
		fireEvent.click(screen.getByTestId("launch-source-selector-button"));

		await waitFor(() => {
			expect(recorderState.value.setRecordingMode).toHaveBeenCalledWith("screen");
		});
		// The snapshot taken on entry is what gets restored, not the camera-only
		// values the mode forced.
		expect(recorderState.value.microphoneEnabled).toBe(false);
		expect(recorderState.value.setSystemAudioEnabled).toHaveBeenLastCalledWith(true);
		expect(recorderState.value.setWebcamEnabled).toHaveBeenLastCalledWith(true);
	});
});
