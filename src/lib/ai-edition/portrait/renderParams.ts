// Derived render parameters for the portrait compositor.
//
// The editor stores INTENT (a mode, a 0..1 blur strength, an outline width in
// 1080p output pixels). The preview shader and the export shader must not each
// invent their own conversion from intent to pixels — that is how a preview
// that looks right turns into an export whose outline is twice as thick. This
// module is the single source of that derivation. It is deliberately pure:
// no DOM, no WebGL, no document schema, so it can be shared by the renderer,
// the Rust scene serialiser and unit tests.

import {
	normalizePortraitBlurStrength,
	normalizePortraitMode,
	normalizePortraitOutlineColor,
	normalizePortraitOutlineWidth,
	type PortraitBackgroundMode,
	portraitModeNeedsMatte,
	portraitOutlineIsActive,
} from "./config";

/** Shader mode codes. Must stay in sync with HLSL/MSL and the WebGL2 uniform. */
export const PORTRAIT_MODE_CODE: Readonly<Record<PortraitBackgroundMode, number>> = {
	none: 0,
	cutout: 1,
	blur: 2,
	virtual: 3,
};

/**
 * Matte videos carry alpha in the Y plane at BT.709 limited range (16..235).
 * H.264 quantisation can push 16 slightly below zero and 235 slightly above,
 * so the shader must CLAMP the restored value — these constants intentionally
 * describe the ideal mapping, not the tolerance.
 */
export const MATTE_ALPHA_SCALE = 255 / 219;
export const MATTE_ALPHA_OFFSET = -16 / 219;

/** Reference height the user-facing outline width is expressed against. */
const REFERENCE_HEIGHT_PX = 1080;
/** Blur strength 1 at 1080p means a 24 px radius. */
const MAX_BLUR_RADIUS_PX = 24;
/** Feathering in matte texels; a 720p matte gets one texel, 2160p gets three. */
const MAX_EDGE_FEATHER_TEXELS = 3;

export interface PortraitRenderInputs {
	mode: unknown;
	blurStrength: unknown;
	outlineEnabled: unknown;
	outlineColor: unknown;
	outlineWidth: unknown;
	/** Render target height in output pixels. Non-finite/non-positive falls back to 1080. */
	outputHeight: number;
	/** Matte video height in pixels. Non-finite/non-positive falls back to 1080. */
	matteHeight: number;
}

export interface PortraitRenderParams {
	/** Value for the shader's `u_mode` uniform; 0 disables the whole effect. */
	modeCode: number;
	needsMatte: boolean;
	/** Restore alpha from the limited-range Y sample: clamp(y * scale + offset). */
	alphaScale: number;
	alphaOffset: number;
	/** 3x3 matte blur radius in texels used to soften segmentation edges. */
	edgeFeatherTexels: number;
	/** Effective outline activation (mode !== none required). */
	outlineEnabled: boolean;
	/** Canonical lowercase `#rrggbb`. */
	outlineColor: string;
	/** Outline dilation radius in MATTE texels, rescaled from 1080p output pixels. */
	outlineRadiusTexels: number;
	/** Background Gaussian radius in OUTPUT pixels, rescaled from 1080p. */
	blurRadiusPx: number;
}

function positiveOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Resolve intent to applied look. All normalisation happens here so a caller
 * can pass raw, hand-edited settings without a partially-normalised shader.
 */
export function resolvePortraitRenderParams(input: PortraitRenderInputs): PortraitRenderParams {
	const mode = normalizePortraitMode(input.mode);
	const outputHeight = positiveOr(input.outputHeight, REFERENCE_HEIGHT_PX);
	const matteHeight = positiveOr(input.matteHeight, REFERENCE_HEIGHT_PX);
	const outputScale = outputHeight / REFERENCE_HEIGHT_PX;
	const matteScale = matteHeight / REFERENCE_HEIGHT_PX;
	const outlineEnabled = portraitOutlineIsActive(mode, input.outlineEnabled === true);
	const outlineWidth = normalizePortraitOutlineWidth(input.outlineWidth);

	return {
		modeCode: PORTRAIT_MODE_CODE[mode],
		needsMatte: portraitModeNeedsMatte(mode),
		alphaScale: MATTE_ALPHA_SCALE,
		alphaOffset: MATTE_ALPHA_OFFSET,
		edgeFeatherTexels: Math.max(1, Math.min(MAX_EDGE_FEATHER_TEXELS, matteHeight / 720)),
		outlineEnabled,
		outlineColor: normalizePortraitOutlineColor(input.outlineColor),
		// A zero width must not still dilate by one texel and draw a hairline.
		outlineRadiusTexels: outlineEnabled ? Math.max(0, outlineWidth * matteScale) : 0,
		blurRadiusPx:
			normalizePortraitBlurStrength(input.blurStrength) * MAX_BLUR_RADIUS_PX * outputScale,
	};
}
