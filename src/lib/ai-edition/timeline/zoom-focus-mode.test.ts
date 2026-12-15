import { describe, expect, it } from "vitest";
import { effectiveZoomFocusMode } from "./zoom-focus-mode";

describe("effectiveZoomFocusMode", () => {
	it("follows the region when neither global input forces a mode", () => {
		expect(
			effectiveZoomFocusMode({ focusMode: "auto" }, { cameraOnly: false, autoFocusAll: false }),
		).toBe("auto");
		expect(
			effectiveZoomFocusMode({ focusMode: "manual" }, { cameraOnly: false, autoFocusAll: false }),
		).toBe("manual");
	});

	it("treats an unset mode as manual", () => {
		expect(effectiveZoomFocusMode({}, { cameraOnly: false, autoFocusAll: false })).toBe("manual");
	});

	it("lets the global toggle force auto on a screen recording", () => {
		expect(
			effectiveZoomFocusMode({ focusMode: "manual" }, { cameraOnly: false, autoFocusAll: true }),
		).toBe("auto");
	});

	it("reads camera-only as manual even when the global toggle is on", () => {
		// The toggle is not even rendered in that mode, so honouring it would leave every zoom
		// locked in a mode with no way out.
		expect(
			effectiveZoomFocusMode({ focusMode: "auto" }, { cameraOnly: true, autoFocusAll: true }),
		).toBe("manual");
		expect(
			effectiveZoomFocusMode({ focusMode: "auto" }, { cameraOnly: true, autoFocusAll: false }),
		).toBe("manual");
	});
});
