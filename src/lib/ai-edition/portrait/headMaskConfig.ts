// Virtual Head Mask (人像虚拟头套) configuration — pure, dependency-free data + normalization.
// Mirrors `portrait/config.ts` so it stays importable from editorSettings, preview, export, and tests.

export const HEAD_MASK_PRESETS = [
	"cardboard-box",
	"potato-head",
	"voxel-bro",
	"office-fish",
	"no-signal",
	"screaming-chicken",
	"dog",
	"frog",
	"turtle",
	"shark",
] as const;

export type HeadMaskPresetId = (typeof HEAD_MASK_PRESETS)[number];

export const DEFAULT_HEAD_MASK_ENABLED = false;
export const DEFAULT_HEAD_MASK_PRESET: HeadMaskPresetId = "cardboard-box";
export const DEFAULT_HEAD_MASK_CUSTOM_SRC = "";

/** Multiplier over detected face width. >1 ensures hair/ears are cleanly covered. */
export const DEFAULT_HEAD_MASK_SCALE = 1.4;
export const HEAD_MASK_SCALE_MIN = 0.6;
export const HEAD_MASK_SCALE_MAX = 2.5;

/** Offset normalized to face height (-0.5..0.5). Negative moves up. */
export const DEFAULT_HEAD_MASK_OFFSET_Y = -0.05;
export const DEFAULT_HEAD_MASK_OFFSET_X = 0;
export const HEAD_MASK_OFFSET_MIN = -0.5;
export const HEAD_MASK_OFFSET_MAX = 0.5;

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function isHeadMaskPresetId(value: unknown): value is HeadMaskPresetId {
	return HEAD_MASK_PRESETS.includes(value as HeadMaskPresetId);
}

export function normalizeHeadMaskPreset(value: unknown): HeadMaskPresetId {
	return isHeadMaskPresetId(value) ? value : DEFAULT_HEAD_MASK_PRESET;
}

export function normalizeHeadMaskScale(value: unknown): number {
	if (!isFiniteNumber(value)) return DEFAULT_HEAD_MASK_SCALE;
	return clamp(value, HEAD_MASK_SCALE_MIN, HEAD_MASK_SCALE_MAX);
}

export function normalizeHeadMaskOffset(value: unknown, fallback: number): number {
	if (!isFiniteNumber(value)) return fallback;
	return clamp(value, HEAD_MASK_OFFSET_MIN, HEAD_MASK_OFFSET_MAX);
}

export function normalizeHeadMaskCustomSrc(value: unknown): string {
	return typeof value === "string" ? value.trim() : DEFAULT_HEAD_MASK_CUSTOM_SRC;
}
