// Pure face-tracking trajectory math: One-Euro smoothing, primary-face selection,
// matrix-to-Euler extraction, occlusion hold/fade, and O(log N) frame interpolation.
// Zero DOM / MediaPipe / Three.js imports so it runs identically in Node tests and the browser.

// Version 2 uses 15 fps sampling and retuned One-Euro filters.
export const FACE_TRACK_VERSION = 2;

export interface FaceTrackFrame {
	/** Source video timestamp in seconds. */
	t: number;
	/** Normalized face center X in video frame (0..1, left to right). */
	cx: number;
	/** Normalized face center Y in video frame (0..1, top to bottom). */
	cy: number;
	/** Normalized face width relative to video width (0..1). */
	scale: number;
	/** Head rotation in radians: pitch (nod up/down), yaw (turn left/right), roll (tilt). */
	pitch: number;
	yaw: number;
	roll: number;
	/** Sparse ARKit 52 blendshapes (0..1). */
	blendshapes: Record<string, number>;
	/** 0..1 visibility; smoothly decays during prolonged occlusion. */
	visibility: number;
}

export interface FaceTrackData {
	version: number;
	sourcePath: string;
	fps: number;
	durationSec: number;
	videoWidth: number;
	videoHeight: number;
	frames: FaceTrackFrame[];
}

export interface RawFaceDetection {
	t: number;
	cx: number;
	cy: number;
	scale: number;
	pitch: number;
	yaw: number;
	roll: number;
	blendshapes: Record<string, number>;
}

/**
 * 1€ (One-Euro) adaptive low-pass filter: steady when the head is still,
 * responsive when the head turns quickly.
 */
export class OneEuroFilter {
	private xPrev: number | null = null;
	private dxPrev = 0;
	private tPrev: number | null = null;

	constructor(
		private readonly minCutoff = 1.4,
		private readonly beta = 0.08,
		private readonly dCutoff = 1.0,
	) {}

	private alpha(cutoff: number, dt: number): number {
		const tau = 1 / (2 * Math.PI * cutoff);
		return 1 / (1 + tau / dt);
	}

	filter(value: number, timestampSec: number): number {
		if (this.xPrev === null || this.tPrev === null) {
			this.xPrev = value;
			this.tPrev = timestampSec;
			this.dxPrev = 0;
			return value;
		}
		const dt = Math.max(1e-4, timestampSec - this.tPrev);
		const dx = (value - this.xPrev) / dt;
		const aD = this.alpha(this.dCutoff, dt);
		const dxHat = aD * dx + (1 - aD) * this.dxPrev;
		const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
		const aX = this.alpha(cutoff, dt);
		const xHat = aX * value + (1 - aX) * this.xPrev;

		this.xPrev = xHat;
		this.dxPrev = dxHat;
		this.tPrev = timestampSec;
		return xHat;
	}

	reset(): void {
		this.xPrev = null;
		this.dxPrev = 0;
		this.tPrev = null;
	}
}

/**
 * Extract pitch (X), yaw (Y), roll (Z) in radians from a 4x4 column-major
 * facial transformation matrix (MediaPipe / OpenGL convention).
 */
export function eulerFromMatrix4x4(m: ArrayLike<number>): {
	pitch: number;
	yaw: number;
	roll: number;
} {
	if (m.length < 16) return { pitch: 0, yaw: 0, roll: 0 };
	// Column-major: m[col * 4 + row]
	const r00 = m[0];
	const r10 = m[1];
	const r20 = m[2];
	const r21 = m[6];
	const r22 = m[10];

	const sy = Math.hypot(r00, r10);
	const singular = sy < 1e-6;
	let pitch: number;
	let yaw: number;
	let roll: number;

	if (!singular) {
		pitch = Math.atan2(r21, r22);
		yaw = Math.atan2(-r20, sy);
		roll = Math.atan2(r10, r00);
	} else {
		const r11 = m[5];
		const r12 = m[9];
		pitch = Math.atan2(-r12, r11);
		yaw = Math.atan2(-r20, sy);
		roll = 0;
	}

	// Clamp to physically plausible head angles to guard against solver flips.
	const clampAngle = (v: number, limit: number) => Math.max(-limit, Math.min(limit, v));
	return {
		pitch: clampAngle(pitch, Math.PI * 0.45),
		yaw: clampAngle(yaw, Math.PI * 0.48),
		roll: clampAngle(roll, Math.PI * 0.45),
	};
}

export interface FaceCandidate {
	cx: number;
	cy: number;
	width: number;
	height: number;
}

/**
 * Pick the primary speaker's face when multiple faces appear in frame:
 * prefers the largest face weighted by proximity to the previous tracked center.
 */
export function selectPrimaryFaceIndex(
	candidates: readonly FaceCandidate[],
	previousCenter: { cx: number; cy: number } | null,
): number {
	if (candidates.length === 0) return -1;
	if (candidates.length === 1) return 0;

	let bestIndex = 0;
	let bestScore = -Infinity;
	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];
		const area = Math.max(1e-5, c.width * c.height);
		let proximityWeight = 1;
		if (previousCenter) {
			const dist = Math.hypot(c.cx - previousCenter.cx, c.cy - previousCenter.cy);
			proximityWeight = 1 / (1 + dist * 4);
		}
		const score = area * proximityWeight;
		if (score > bestScore) {
			bestScore = score;
			bestIndex = i;
		}
	}
	return bestIndex;
}

const OCCLUSION_HOLD_SEC = 0.4;
const OCCLUSION_FADE_SEC = 0.4;
const REACQUIRE_RAMP_SEC = 0.2;
const MAX_JUMP_PER_STEP = 0.35;
const MAX_SCALE_RATIO_JUMP = 1.9;

/**
 * Compensate for MediaPipe's 2D landmark bounding box narrowing when the speaker
 * turns their head sideways (yaw), keeping the 3D head mask at a steady size.
 */
export function compensateYawScale(rawScale: number, yawRad: number): number {
	const cosFactor = Math.max(0.7, Math.cos(Math.min(Math.PI * 0.42, Math.abs(yawRad)) * 0.85));
	return Math.max(0.02, Math.min(1.5, rawScale / cosFactor));
}

/**
 * Smooth a sequence of raw detections (where `null` marks a missed/occluded frame)
 * using One-Euro Filters, yaw-compensated scale, outlier spike rejection,
 * smooth occlusion hold/fade, and gentle re-acquisition blending.
 */
export function smoothFaceTrack(
	samples: readonly { t: number; detection: RawFaceDetection | null }[],
): FaceTrackFrame[] {
	const cxFilter = new OneEuroFilter(2.2, 0.35);
	const cyFilter = new OneEuroFilter(2.2, 0.35);
	const scaleFilter = new OneEuroFilter(1.5, 0.12);
	const pitchFilter = new OneEuroFilter(2.6, 0.4);
	const yawFilter = new OneEuroFilter(2.6, 0.4);
	const rollFilter = new OneEuroFilter(2.6, 0.4);
	const bsFilters = new Map<string, OneEuroFilter>();

	const frames: FaceTrackFrame[] = [];
	let lastFrame: FaceTrackFrame | null = null;
	let lastSeenTime = -Infinity;
	let reacquireStartTime = -Infinity;
	let reacquireFromVisibility = 1;
	let consecutiveOutliers = 0;

	for (const { t, detection } of samples) {
		let accepted = detection;

		// Reject single-frame impossible teleport jumps or scale spikes (e.g. brief
		// false positive in background) while allowing real motion if sustained for 2+ frames.
		if (accepted && lastFrame && t - lastSeenTime <= OCCLUSION_HOLD_SEC) {
			const dist = Math.hypot(accepted.cx - lastFrame.cx, accepted.cy - lastFrame.cy);
			const compScale = compensateYawScale(accepted.scale, accepted.yaw);
			const scaleRatio = Math.max(
				compScale / Math.max(0.02, lastFrame.scale),
				lastFrame.scale / Math.max(0.02, compScale),
			);
			if (dist > MAX_JUMP_PER_STEP || scaleRatio > MAX_SCALE_RATIO_JUMP) {
				consecutiveOutliers += 1;
				if (consecutiveOutliers < 2) {
					accepted = null;
				} else {
					consecutiveOutliers = 0;
				}
			} else {
				consecutiveOutliers = 0;
			}
		} else if (accepted) {
			consecutiveOutliers = 0;
		}

		if (accepted) {
			const gap = t - lastSeenTime;
			if (lastFrame && gap > OCCLUSION_HOLD_SEC + OCCLUSION_FADE_SEC) {
				cxFilter.reset();
				cyFilter.reset();
				scaleFilter.reset();
				pitchFilter.reset();
				yawFilter.reset();
				rollFilter.reset();
				bsFilters.clear();
				reacquireStartTime = t;
				reacquireFromVisibility = 0;
			} else if (lastFrame && gap > OCCLUSION_HOLD_SEC) {
				reacquireStartTime = t;
				reacquireFromVisibility = lastFrame.visibility;
			}

			const blendshapes: Record<string, number> = {};
			for (const [name, rawValue] of Object.entries(accepted.blendshapes)) {
				let filter = bsFilters.get(name);
				if (!filter) {
					filter = new OneEuroFilter(4.0, 0.5);
					bsFilters.set(name, filter);
				}
				const smoothed = Math.max(0, Math.min(1, filter.filter(rawValue, t)));
				if (smoothed >= 0.005) {
					blendshapes[name] = Math.round(smoothed * 1000) / 1000;
				}
			}

			const compensatedScale = compensateYawScale(accepted.scale, accepted.yaw);
			let visibility = 1;
			if (reacquireStartTime > -Infinity && t - reacquireStartTime < REACQUIRE_RAMP_SEC) {
				const progress = Math.max(0, Math.min(1, (t - reacquireStartTime) / REACQUIRE_RAMP_SEC));
				// Smooth ease-out cubic ramp back to full visibility
				const eased = 1 - (1 - progress) ** 3;
				visibility = reacquireFromVisibility + (1 - reacquireFromVisibility) * eased;
			}

			const frame: FaceTrackFrame = {
				t,
				cx: cxFilter.filter(accepted.cx, t),
				cy: cyFilter.filter(accepted.cy, t),
				scale: Math.max(0.02, scaleFilter.filter(compensatedScale, t)),
				pitch: pitchFilter.filter(accepted.pitch, t),
				yaw: yawFilter.filter(accepted.yaw, t),
				roll: rollFilter.filter(accepted.roll, t),
				blendshapes,
				visibility,
			};
			frames.push(frame);
			lastFrame = frame;
			lastSeenTime = t;
		} else if (lastFrame) {
			const missedFor = t - lastSeenTime;
			if (missedFor <= OCCLUSION_HOLD_SEC) {
				frames.push({ ...lastFrame, t, visibility: 1 });
			} else if (missedFor <= OCCLUSION_HOLD_SEC + OCCLUSION_FADE_SEC) {
				const fade = 1 - (missedFor - OCCLUSION_HOLD_SEC) / OCCLUSION_FADE_SEC;
				// Smooth cosine fade out
				const smoothFade = 0.5 - 0.5 * Math.cos(Math.max(0, fade) * Math.PI);
				const heldFrame: FaceTrackFrame = { ...lastFrame, t, visibility: smoothFade };
				frames.push(heldFrame);
				lastFrame = heldFrame;
			} else {
				const hiddenFrame: FaceTrackFrame = { ...lastFrame, t, visibility: 0 };
				frames.push(hiddenFrame);
				lastFrame = hiddenFrame;
			}
		}
	}

	return frames;
}

function lerp(a: number, b: number, alpha: number): number {
	return a + (b - a) * alpha;
}

/**
 * Sample a smoothed face track at any arbitrary timestamp using O(log N) binary search
 * and linear interpolation across pose + blendshapes.
 */
export function sampleFaceTrack(track: FaceTrackData, timeSec: number): FaceTrackFrame | null {
	const frames = track.frames;
	if (frames.length === 0) return null;
	if (frames.length === 1) return frames[0];
	if (timeSec <= frames[0].t) return frames[0];
	const last = frames[frames.length - 1];
	if (timeSec >= last.t) return last;

	let lo = 0;
	let hi = frames.length - 1;
	while (lo + 1 < hi) {
		const mid = (lo + hi) >> 1;
		if (frames[mid].t <= timeSec) lo = mid;
		else hi = mid;
	}

	const a = frames[lo];
	const b = frames[hi];
	const span = b.t - a.t;
	const alpha = span > 1e-6 ? Math.max(0, Math.min(1, (timeSec - a.t) / span)) : 0;

	const blendshapes: Record<string, number> = {};
	for (const key of Object.keys(a.blendshapes)) {
		const val = lerp(a.blendshapes[key] ?? 0, b.blendshapes[key] ?? 0, alpha);
		if (val >= 0.005) blendshapes[key] = val;
	}
	for (const key of Object.keys(b.blendshapes)) {
		if (key in blendshapes) continue;
		const val = lerp(a.blendshapes[key] ?? 0, b.blendshapes[key] ?? 0, alpha);
		if (val >= 0.005) blendshapes[key] = val;
	}

	return {
		t: timeSec,
		cx: lerp(a.cx, b.cx, alpha),
		cy: lerp(a.cy, b.cy, alpha),
		scale: lerp(a.scale, b.scale, alpha),
		pitch: lerp(a.pitch, b.pitch, alpha),
		yaw: lerp(a.yaw, b.yaw, alpha),
		roll: lerp(a.roll, b.roll, alpha),
		blendshapes,
		visibility: lerp(a.visibility, b.visibility, alpha),
	};
}
