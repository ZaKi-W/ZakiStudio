// Portrait (人像抠图) configuration — the pure, dependency-free half of the feature.
//
// Everything here is data + normalization: no DOM, no fs, no React, no schema import.
// That keeps it importable from the editor settings layer, from the scene serializer
// that feeds the native compositor, and from unit tests, without any of those three
// pulling in each other.
//
// The APPLIED look (blur radius in px, outline radius in matte texels, matte edge
// feather) is derived from these values by `portrait/renderParams.ts`, which is the
// single source both the preview shader and the export shader read from — see that
// module for why the derivation must not be duplicated per renderer.

/**
 * Which platform engine produced (or will produce) a matte.
 *
 * Declared HERE rather than in the schema, the IPC contract or the main-process
 * cache key because all three need it and none of them may import each other: the
 * schema is vendored and must stay alias-free for the Electron main bundle, the IPC
 * contract is shared with a sandboxed preload, and the cache key needs `node:crypto`.
 * One definition, three consumers — a second copy is how `"apple-vision"` and
 * `"appleVision"` end up both in the wild.
 *
 * - `apple-vision` — macOS, `VNGeneratePersonSegmentationRequest` via a Swift helper.
 * - `onnx-rvm`     — Windows, Robust Video Matting through ONNX Runtime.
 */
export type MatteEngineId = "apple-vision" | "onnx-rvm";

export const MATTE_ENGINES: readonly MatteEngineId[] = ["apple-vision", "onnx-rvm"] as const;

export function isMatteEngineId(value: unknown): value is MatteEngineId {
	return MATTE_ENGINES.includes(value as MatteEngineId);
}

/**
 * What happens to the camera's ORIGINAL background.
 *
 * - `none`    — untouched. No matte is generated, no WebGL canvas is mounted; the
 *               preview stays on the plain DOM `<video>` exactly as it is today.
 * - `cutout`  — transparent. Only the person (plus the optional outline) is drawn,
 *               so the camera rect shows whatever is behind it (wallpaper, screen).
 * - `blur`    — the original background is kept but blurred, then the sharp person
 *               is composited back on top.
 * - `virtual` — the original background is replaced by `portraitVirtualBackground`
 *               (solid colour / CSS gradient / wallpaper image / uploaded data URL).
 *
 * The outline is orthogonal to this: it is drawn along the person's silhouette in
 * every mode except `none`, where there is no matte to derive a silhouette from.
 */
export type PortraitBackgroundMode = "none" | "cutout" | "blur" | "virtual";

export const PORTRAIT_BACKGROUND_MODES: readonly PortraitBackgroundMode[] = [
	"none",
	"cutout",
	"blur",
	"virtual",
] as const;

export const DEFAULT_PORTRAIT_MODE: PortraitBackgroundMode = "none";

/** 0..1, mapped to a blur radius by `renderParams`. 0 is a no-op blur. */
export const DEFAULT_PORTRAIT_BLUR_STRENGTH = 0.5;
export const PORTRAIT_BLUR_STRENGTH_MIN = 0;
export const PORTRAIT_BLUR_STRENGTH_MAX = 1;

/** Outline is off by default: it is a stylistic choice, not part of any mode. */ export const DEFAULT_PORTRAIT_OUTLINE_ENABLED = false;
/**
 * White, in the module's canonical lowercase `#rrggbb` form.
 *
 * The spec writes the default as `#FFFFFF`; hex case carries no meaning, and every
 * value that leaves this module is lowercased by {@link normalizePortraitOutlineColor}.
 * Keeping the constant in the same case as the normaliser's output is what stops a
 * caller from having to distinguish "the default" from "a normalised user value".
 */
export const DEFAULT_PORTRAIT_OUTLINE_COLOR = "#ffffff";
/** Width in OUTPUT pixels at a 1080p-tall frame; `renderParams` rescales it per render size. */
export const DEFAULT_PORTRAIT_OUTLINE_WIDTH = 4;
export const PORTRAIT_OUTLINE_WIDTH_MIN = 0;
export const PORTRAIT_OUTLINE_WIDTH_MAX = 24;

/**
 * Virtual background default. Deliberately the same string the screen wallpaper uses
 * (`/wallpapers/wallpaper1.jpg`) rather than a portrait-specific asset: the picker
 * reuses the existing wallpaper tree, so a fresh project starts on something the
 * user can already recognise from the Background pane.
 */
export const DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND = "/wallpapers/wallpaper1.jpg";

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/**
 * Anything that is not one of the four known modes falls back to `none`.
 *
 * `none` is the safe fallback rather than, say, `cutout`: an unrecognised value
 * means the document was written by a build we do not understand, and rendering a
 * person without a background on a guess is far more disruptive than rendering the
 * camera untouched.
 */
export function normalizePortraitMode(value: unknown): PortraitBackgroundMode {
	return PORTRAIT_BACKGROUND_MODES.includes(value as PortraitBackgroundMode)
		? (value as PortraitBackgroundMode)
		: DEFAULT_PORTRAIT_MODE;
}

export function normalizePortraitBlurStrength(value: unknown): number {
	if (!isFiniteNumber(value)) return DEFAULT_PORTRAIT_BLUR_STRENGTH;
	return clamp(value, PORTRAIT_BLUR_STRENGTH_MIN, PORTRAIT_BLUR_STRENGTH_MAX);
}

/**
 * Outline width in output pixels. Clamped rather than rejected so a hand-edited
 * document with an absurd value still renders something sane instead of failing to
 * parse the whole project.
 */
export function normalizePortraitOutlineWidth(value: unknown): number {
	if (!isFiniteNumber(value)) return DEFAULT_PORTRAIT_OUTLINE_WIDTH;
	return clamp(value, PORTRAIT_OUTLINE_WIDTH_MIN, PORTRAIT_OUTLINE_WIDTH_MAX);
}

/**
 * Normalises to lowercase `#rrggbb`. `#rgb` is expanded rather than rejected so a
 * colour typed by hand (`#fff`) behaves like the picker's own output.
 *
 * Anything unparseable — a CSS function, a named colour, `transparent` — falls back
 * to the default white. The outline is a thin band; rendering it in a wrong-but-valid
 * colour would be worse than rendering it in the documented default.
 */
export function normalizePortraitOutlineColor(value: unknown): string {
	if (typeof value !== "string") return DEFAULT_PORTRAIT_OUTLINE_COLOR;
	const trimmed = value.trim();
	if (!HEX_COLOR.test(trimmed)) return DEFAULT_PORTRAIT_OUTLINE_COLOR;
	if (trimmed.length === 4) {
		const [, r, g, b] = trimmed;
		return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
	}
	return trimmed.toLowerCase();
}

export function normalizePortraitVirtualBackground(value: unknown): string {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND;
}

/** True when this mode consumes a matte, i.e. when one must be generated and bound. */
export function portraitModeNeedsMatte(mode: PortraitBackgroundMode): boolean {
	return mode !== "none";
}

/**
 * True when the outline will actually be drawn. The outline is derived from the
 * matte's silhouette, so it is inert while the mode is `none` — the UI disables the
 * toggle there rather than showing a control that does nothing.
 */
export function portraitOutlineIsActive(
	mode: PortraitBackgroundMode,
	outlineEnabled: boolean,
): boolean {
	return outlineEnabled && portraitModeNeedsMatte(mode);
}
