// The matte VIDEO CONTRACT — the one place that defines what a generated matte file
// is, so the Swift helper, the ONNX helper, the cache key and both renderers cannot
// drift apart.
//
// A matte is a grey-scale alpha track for one camera file:
//
//   * container  H.264 in MP4, yuv420p
//   * alpha      the **Y plane**, BT.709 **limited** range (16..235), like every
//                other video this app decodes. The renderers sample Y through the
//                same `yuv709_limited` Y normalisation the camera itself uses, so
//                there is no second colour convention to get wrong.
//   * chroma     constant 128 on both U and V. Alpha has no colour; neutral chroma
//                keeps the encoder from spending bits on it and keeps a decoder's
//                chroma upsampling from bleeding into the luma it is derived from.
//   * frames     **no B-frames**, short GOP.
//
// LOSSLESS IS NOT ON OFFER, and the renderers must account for it: H.264 quantisation
// on a flat field was measured undershooting 16 down to 0 on a handful of pixels per
// frame, and it can equally overshoot past 235. The alpha a renderer recovers from Y
// must therefore be CLAMPED to 0..1 — an unclamped negative alpha from an undershoot
// would otherwise be added to the colour it multiplies.
//
// The no-B-frame / short-GOP rule is a preview requirement, not an encoding
// preference. The preview drives two `<video>` elements (camera + matte) and keeps
// them in lockstep by seeking; B-frames reorder presentation against decode order,
// which shows up as the matte leading or lagging the camera by a frame at every
// seek — i.e. a halo that jumps around while scrubbing. A short GOP bounds how far
// a seek has to decode before it reaches the target frame.
//
// Bump `MATTE_FORMAT_VERSION` whenever any of the above changes. It is part of the
// cache key, so a bump invalidates every matte in the field instead of silently
// compositing a file that no longer means what the shader assumes.

/** Bump on any change to the pixel / container contract described above. */
export const MATTE_FORMAT_VERSION = 1;

/**
 * Default long edge of a generated matte, in pixels.
 *
 * Deliberately NOT "same resolution as the camera". Apple Vision's `accurate`
 * person segmentation and RVM both work at a few hundred pixels internally and
 * upsample; a matte at the camera's full resolution costs disk and decode time for
 * detail neither engine produced. 1280 keeps hair edges crisp after the shader's
 * edge smoothing while staying cheap enough to keep two extra decoders running in
 * the preview.
 *
 * The aspect ratio of the source is always preserved (see `resolveMatteDimensions`),
 * because the renderers sample the matte through the SAME uv rect as the camera.
 */
export const MATTE_DEFAULT_LONG_EDGE_PX = 1280;

/** Hard bounds, so a hand-edited document cannot ask for a 1px or 16k matte. */
export const MATTE_MIN_LONG_EDGE_PX = 64;
export const MATTE_MAX_LONG_EDGE_PX = 3840;

/** Shortest GOP the helpers are allowed to emit, in frames. */
export const MATTE_MAX_GOP_FRAMES = 12;

export interface MatteDimensions {
	width: number;
	height: number;
}

/**
 * Target dimensions for a matte of a `sourceWidth` x `sourceHeight` camera file.
 *
 * Never upscales: a matte larger than its source carries no information the engine
 * produced, and the extra pixels would only cost decode time in the preview.
 *
 * Dimensions are snapped to even numbers because H.264 4:2:0 subsamples chroma at
 * half resolution on both axes — an odd width or height has no valid subsampling
 * and the encoder either rejects it or pads silently. This is the same rule
 * `mp4ExportSettings` / `outputFormat` apply to the export frame. The snap can move
 * the aspect ratio by up to one pixel per axis, which is invisible: the renderers
 * address the matte through the camera's uv rect (fractions), not through its
 * pixel size.
 */
export function resolveMatteDimensions(
	sourceWidth: number,
	sourceHeight: number,
	requestedLongEdgePx: number = MATTE_DEFAULT_LONG_EDGE_PX,
): MatteDimensions {
	const srcW = Math.max(1, Math.floor(sourceWidth));
	const srcH = Math.max(1, Math.floor(sourceHeight));
	const srcLongEdge = Math.max(srcW, srcH);

	const requested = Number.isFinite(requestedLongEdgePx)
		? Math.min(MATTE_MAX_LONG_EDGE_PX, Math.max(MATTE_MIN_LONG_EDGE_PX, requestedLongEdgePx))
		: MATTE_DEFAULT_LONG_EDGE_PX;

	// No upscale: below the target the source size IS the answer.
	if (srcLongEdge <= requested) {
		return { width: toEven(srcW), height: toEven(srcH) };
	}

	const scale = requested / srcLongEdge;
	return { width: toEven(srcW * scale), height: toEven(srcH * scale) };
}

function toEven(value: number): number {
	return Math.max(2, Math.round(value / 2) * 2);
}
