import { describe, expect, it } from "vitest";
import {
	DEFAULT_PORTRAIT_BLUR_STRENGTH,
	DEFAULT_PORTRAIT_MODE,
	DEFAULT_PORTRAIT_OUTLINE_COLOR,
	DEFAULT_PORTRAIT_OUTLINE_WIDTH,
	DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND,
	normalizePortraitBlurStrength,
	normalizePortraitMode,
	normalizePortraitOutlineColor,
	normalizePortraitOutlineWidth,
	normalizePortraitVirtualBackground,
	PORTRAIT_BACKGROUND_MODES,
	portraitModeNeedsMatte,
	portraitOutlineIsActive,
} from "./config";

describe("portrait background mode", () => {
	it("accepts every declared mode verbatim", () => {
		for (const mode of PORTRAIT_BACKGROUND_MODES) {
			expect(normalizePortraitMode(mode)).toBe(mode);
		}
	});

	it("falls back to none for an unknown mode", () => {
		// `none` is the safe fallback: an unrecognised value means the document was
		// written by a build we do not understand, and dropping the camera background
		// on a guess is far more disruptive than leaving the camera untouched.
		expect(normalizePortraitMode("chroma-key")).toBe(DEFAULT_PORTRAIT_MODE);
		expect(normalizePortraitMode(undefined)).toBe("none");
		expect(normalizePortraitMode(null)).toBe("none");
		expect(normalizePortraitMode(42)).toBe("none");
	});

	it("needs a matte for every mode except none", () => {
		expect(portraitModeNeedsMatte("none")).toBe(false);
		expect(portraitModeNeedsMatte("cutout")).toBe(true);
		expect(portraitModeNeedsMatte("blur")).toBe(true);
		expect(portraitModeNeedsMatte("virtual")).toBe(true);
	});
});

describe("portrait outline activation", () => {
	it("is inert while the mode is none, even when the toggle is on", () => {
		// The outline is derived from the matte's silhouette. With no matte there is
		// nothing to outline, so the toggle must not claim to do something.
		expect(portraitOutlineIsActive("none", true)).toBe(false);
	});

	it("is active only when both the toggle and a matte-consuming mode are set", () => {
		expect(portraitOutlineIsActive("cutout", true)).toBe(true);
		expect(portraitOutlineIsActive("blur", true)).toBe(true);
		expect(portraitOutlineIsActive("virtual", true)).toBe(true);
		expect(portraitOutlineIsActive("cutout", false)).toBe(false);
	});
});

describe("portrait blur strength", () => {
	it("keeps an in-range value untouched", () => {
		expect(normalizePortraitBlurStrength(0)).toBe(0);
		expect(normalizePortraitBlurStrength(0.25)).toBe(0.25);
		expect(normalizePortraitBlurStrength(1)).toBe(1);
	});

	it("clamps out-of-range values instead of rejecting them", () => {
		expect(normalizePortraitBlurStrength(-3)).toBe(0);
		expect(normalizePortraitBlurStrength(7)).toBe(1);
	});

	it("falls back to the default for non-finite input", () => {
		expect(normalizePortraitBlurStrength(Number.NaN)).toBe(DEFAULT_PORTRAIT_BLUR_STRENGTH);
		expect(normalizePortraitBlurStrength(Number.POSITIVE_INFINITY)).toBe(
			DEFAULT_PORTRAIT_BLUR_STRENGTH,
		);
		expect(normalizePortraitBlurStrength("0.5")).toBe(DEFAULT_PORTRAIT_BLUR_STRENGTH);
		expect(normalizePortraitBlurStrength(undefined)).toBe(DEFAULT_PORTRAIT_BLUR_STRENGTH);
	});
});

describe("portrait outline width", () => {
	it("keeps an in-range value untouched", () => {
		expect(normalizePortraitOutlineWidth(0)).toBe(0);
		expect(normalizePortraitOutlineWidth(8)).toBe(8);
		expect(normalizePortraitOutlineWidth(24)).toBe(24);
	});

	it("clamps out-of-range values", () => {
		expect(normalizePortraitOutlineWidth(-1)).toBe(0);
		expect(normalizePortraitOutlineWidth(9999)).toBe(24);
	});

	it("falls back to the default for non-numeric input", () => {
		expect(normalizePortraitOutlineWidth(Number.NaN)).toBe(DEFAULT_PORTRAIT_OUTLINE_WIDTH);
		expect(normalizePortraitOutlineWidth(null)).toBe(DEFAULT_PORTRAIT_OUTLINE_WIDTH);
	});
});

describe("portrait outline colour", () => {
	it("normalises to lowercase #rrggbb", () => {
		expect(normalizePortraitOutlineColor("#FFFFFF")).toBe("#ffffff");
		expect(normalizePortraitOutlineColor("  #27E0C1  ")).toBe("#27e0c1");
	});

	it("expands #rgb rather than rejecting it", () => {
		expect(normalizePortraitOutlineColor("#FFF")).toBe("#ffffff");
		expect(normalizePortraitOutlineColor("#0a0")).toBe("#00aa00");
	});

	it("falls back to white for anything unparseable", () => {
		// A thin band in a wrong-but-valid colour would be worse than the documented
		// default, so CSS functions / named colours / transparent all degrade to white.
		for (const value of [
			"transparent",
			"rgb(255,255,255)",
			"white",
			"#12345",
			"#gggggg",
			"",
			42,
			null,
			undefined,
		]) {
			expect(normalizePortraitOutlineColor(value)).toBe(DEFAULT_PORTRAIT_OUTLINE_COLOR);
		}
	});
});

describe("portrait virtual background", () => {
	it("keeps a non-empty string, trimmed", () => {
		expect(normalizePortraitVirtualBackground("  #123456  ")).toBe("#123456");
		expect(normalizePortraitVirtualBackground("/wallpapers/wallpaper3.jpg")).toBe(
			"/wallpapers/wallpaper3.jpg",
		);
		expect(normalizePortraitVirtualBackground("data:image/png;base64,AAAA")).toBe(
			"data:image/png;base64,AAAA",
		);
	});

	it("falls back to the default wallpaper for empty or non-string input", () => {
		expect(normalizePortraitVirtualBackground("")).toBe(DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND);
		expect(normalizePortraitVirtualBackground("   ")).toBe(DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND);
		expect(normalizePortraitVirtualBackground(undefined)).toBe(DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND);
		expect(normalizePortraitVirtualBackground(7)).toBe(DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND);
	});
});
