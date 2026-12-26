import * as THREE from "three";
import type { EditorSettingsSnapshot } from "@/lib/ai-edition/store/editorSettings";
import { useFaceTrackStore } from "@/lib/ai-edition/store/faceTrackStore";
import type { CompositorClipInput } from "@/native/contracts";
import type { SceneDescription } from "@/native/sceneDescription";
import { type FaceTrackData, sampleFaceTrack } from "./faceTrack";
import { streamRawMask } from "./headMaskRawVideo";
import {
	applyHeadMaskFrame,
	computeHeadMaskRoi,
	createHeadMaskScene,
	type HeadMaskRoiBounds,
	resizeHeadMaskRoi,
} from "./headMaskRenderer";
import { probeWebCodecsH264Config, streamPackedMask } from "./headMaskWebCodecs";
import { createHeadMaskRig } from "./proceduralHeads";

// Each WebCodecs frame holds two halves inside 1920 × 1080.
const MAX_WEBCODECS_ROI_WIDTH = 960;
const MAX_WEBCODECS_ROI_HEIGHT = 1080;
const MAX_FALLBACK_ROI_LONG_EDGE = 768;

export interface BakeHeadMaskOptions {
	clips: CompositorClipInput[];
	scene?: SceneDescription;
	settings: EditorSettingsSnapshot;
	fps: number;
	onProgress?: (percent: number) => void;
	signal?: AbortSignal;
}

export interface BakeHeadMaskResult {
	clips: CompositorClipInput[];
	scene?: SceneDescription;
	cleanup: () => Promise<void>;
}

export interface MergedBakeSegment {
	startSec: number;
	endSec: number;
	durationSec: number;
	frameCount: number;
	bakedOffsetSec: number;
}

interface TimeRange {
	startSec: number;
	endSec: number;
}

interface BakeTarget {
	key: string;
	sourcePath: string;
	mattePath: string | null;
	hasAudio: boolean;
	activeRanges: TimeRange[];
}

/**
 * Merge kept timeline clip ranges into frame-aligned non-overlapping segments.
 * Returns `null` if the kept ranges cover >= 85% of the raw source duration
 * (in which case full-file baking is simpler and just as fast).
 */
export function computeBakeSegments(
	activeRanges: readonly TimeRange[],
	durationSec: number,
	fps: number,
): MergedBakeSegment[] | null {
	if (durationSec <= 0 || activeRanges.length === 0) return null;

	const clamped: TimeRange[] = [];
	for (const r of activeRanges) {
		const s = Math.max(0, Math.min(durationSec, r.startSec - 0.05));
		const e = Math.max(s, Math.min(durationSec, r.endSec + 0.05));
		if (e - s > 1 / fps) {
			clamped.push({ startSec: s, endSec: e });
		}
	}
	if (clamped.length === 0) return null;
	clamped.sort((a, b) => a.startSec - b.startSec);

	// Adaptively increase merge gap if there are too many tiny segments so FFmpeg
	// stays under 30 inputs while still skipping large cut-out regions.
	const mergeWithGap = (gapSec: number): TimeRange[] => {
		const out: TimeRange[] = [{ ...clamped[0] }];
		for (let i = 1; i < clamped.length; i++) {
			const prev = out[out.length - 1];
			if (clamped[i].startSec <= prev.endSec + gapSec) {
				prev.endSec = Math.max(prev.endSec, clamped[i].endSec);
			} else {
				out.push({ ...clamped[i] });
			}
		}
		return out;
	};

	let merged = mergeWithGap(1.0);
	if (merged.length > 30) merged = mergeWithGap(2.5);
	if (merged.length > 30) merged = mergeWithGap(5.0);
	if (merged.length > 30) return null;

	const segments: MergedBakeSegment[] = [];
	let bakedOffsetSec = 0;
	for (const r of merged) {
		const startFrame = Math.max(0, Math.floor(r.startSec * fps));
		const endFrame = Math.min(Math.ceil(durationSec * fps), Math.ceil(r.endSec * fps));
		const frameCount = Math.max(1, endFrame - startFrame);
		const startSec = startFrame / fps;
		const duration = frameCount / fps;
		segments.push({
			startSec,
			endSec: startSec + duration,
			durationSec: duration,
			frameCount,
			bakedOffsetSec,
		});
		bakedOffsetSec += duration;
	}

	// Only activate segment-only baking when it saves at least 15% of the source video.
	if (bakedOffsetSec >= durationSec * 0.85) return null;
	return segments;
}

/**
 * Shift per-clip region timestamps in a `SceneDescription` when a clip's `screenPath`
 * was baked from concatenated kept segments instead of the full raw recording.
 */
export function remapSceneForBakedClips(
	scene: SceneDescription,
	rewrittenClips: CompositorClipInput[],
	clipTimeDeltas: ReadonlyMap<number, number>,
): SceneDescription {
	if (clipTimeDeltas.size === 0) {
		return { ...scene, clips: rewrittenClips };
	}
	const shiftRegion = <T extends { clipIndex?: number; startSec: number; endSec: number }>(
		r: T,
	): T => {
		const idx = r.clipIndex ?? (rewrittenClips.length === 1 ? 0 : undefined);
		const delta = idx !== undefined ? clipTimeDeltas.get(idx) : undefined;
		if (delta === undefined || Math.abs(delta) < 1e-6) return r;
		return {
			...r,
			startSec: Math.max(0, r.startSec + delta),
			endSec: Math.max(0, r.endSec + delta),
		};
	};
	return {
		...scene,
		clips: rewrittenClips,
		zoomRegions: scene.zoomRegions.map(shiftRegion),
		annotations: scene.annotations.map(shiftRegion),
		cameraFullscreenRegions: scene.cameraFullscreenRegions.map(shiftRegion),
		speedRegions: scene.speedRegions.map(shiftRegion),
		tilt3dRegions: scene.tilt3dRegions.map(shiftRegion),
	};
}

function isTimeInRanges(t: number, ranges: readonly TimeRange[]): boolean {
	if (ranges.length === 0) return true;
	for (const r of ranges) {
		if (t >= r.startSec - 0.1 && t <= r.endSec + 0.1) return true;
	}
	return false;
}

export interface MaskFrameStream {
	renderer: THREE.WebGLRenderer;
	scene: THREE.Scene;
	camera: THREE.Camera;
	renderW: number;
	renderH: number;
	totalFrames: number;
	prepareFrame: (frame: number) => boolean;
	write: (data: Uint8Array) => Promise<{ done: boolean }>;
	report: (emitted: number, total: number) => void;
	signal?: AbortSignal;
}

async function renderTargetFrames(
	track: FaceTrackData,
	roi: HeadMaskRoiBounds,
	settings: EditorSettingsSnapshot,
	videoW: number,
	videoH: number,
	bakeFps: number,
	segments: MergedBakeSegment[] | null,
	ranges: TimeRange[],
	config: VideoEncoderConfig | null,
	callbacks: Pick<MaskFrameStream, "write" | "report" | "signal">,
) {
	const { renderW, renderH } = roi;
	const renderer = new THREE.WebGLRenderer({
		alpha: !config,
		antialias: !config,
		powerPreference: "high-performance",
	});
	renderer.setSize(config ? renderW * 2 : renderW, renderH, false);
	renderer.setClearColor(0, 0);
	renderer.toneMapping = THREE.ACESFilmicToneMapping;
	renderer.toneMappingExposure = 1.08;

	// Keep the camera and rig in source pixels. FFmpeg scales the raster back to this
	// exact rectangle, including when one render dimension is rounded or clamped.
	const { scene, camera, rigAnchor, dispose } = createHeadMaskScene(roi.w, roi.h, renderer);
	const videoRect = { x: -roi.x, y: -roi.y, w: videoW, h: videoH };
	let segmentIndex = 0;
	let firstFrame = 0;
	try {
		const rig = await createHeadMaskRig(
			settings.portraitHeadMaskPreset,
			settings.portraitHeadMaskCustomSrc,
		);
		rigAnchor.add(rig.object);
		try {
			const stream: MaskFrameStream = {
				...callbacks,
				renderer,
				scene,
				camera,
				renderW,
				renderH,
				totalFrames:
					segments?.reduce((n, s) => n + s.frameCount, 0) ??
					Math.max(1, Math.ceil(track.durationSec * bakeFps)),
				prepareFrame(frame) {
					let timeSec = frame / bakeFps;
					if (segments) {
						while (frame >= firstFrame + segments[segmentIndex].frameCount) {
							firstFrame += segments[segmentIndex++].frameCount;
						}
						timeSec = segments[segmentIndex].startSec + (frame - firstFrame) / bakeFps;
					} else if (!isTimeInRanges(timeSec, ranges)) return false;
					return applyHeadMaskFrame({
						rigAnchor,
						rig,
						sample: sampleFaceTrack(track, timeSec),
						canvasW: roi.w,
						canvasH: roi.h,
						videoRect,
						preset: settings.portraitHeadMaskPreset,
						userScale: settings.portraitHeadMaskScale,
						userOffsetX: settings.portraitHeadMaskOffsetX,
						userOffsetY: settings.portraitHeadMaskOffsetY,
					});
				},
			};
			if (config) await streamPackedMask(stream, config, bakeFps);
			else await streamRawMask(stream);
		} finally {
			rigAnchor.remove(rig.object);
			rig.dispose();
		}
	} finally {
		dispose();
		renderer.dispose();
	}
}

export function collectBakeTargets(clips: CompositorClipInput[], needsMatte: boolean) {
	const targetsByKey = new Map<string, BakeTarget>();

	for (const clip of clips) {
		const hasWebcam = Boolean(clip.webcamPath);
		const sourcePath = hasWebcam ? clip.webcamPath : clip.screenPath;
		if (!sourcePath) continue;
		const mattePath = needsMatte && clip.mattePath ? clip.mattePath : null;
		const key = `${sourcePath}::${mattePath ?? ""}`;

		const offset = hasWebcam ? (clip.webcamOffsetSec ?? 0) : 0;
		const clipStart = Math.max(0, (clip.sourceStartSec ?? 0) - offset);
		const clipEnd =
			clip.sourceEndSec !== undefined && clip.sourceEndSec > 0
				? Math.max(clipStart, clip.sourceEndSec - offset)
				: Number.POSITIVE_INFINITY;

		const existing = targetsByKey.get(key);
		if (existing) {
			existing.activeRanges.push({ startSec: clipStart, endSec: clipEnd });
			if (!hasWebcam && clip.hasAudio) existing.hasAudio = true;
		} else {
			targetsByKey.set(key, {
				key,
				sourcePath,
				mattePath,
				hasAudio: !hasWebcam && clip.hasAudio,
				activeRanges: [{ startSec: clipStart, endSec: clipEnd }],
			});
		}
	}

	return Array.from(targetsByKey.values());
}

/**
 * Bake the virtual head mask into temporary camera/matte video files before
 * handing `clips` to the native compositor. No-op when the feature is disabled.
 */
export async function bakeHeadMaskForExport(
	options: BakeHeadMaskOptions,
): Promise<BakeHeadMaskResult> {
	const { clips, scene, settings, fps, onProgress, signal } = options;
	const noop: BakeHeadMaskResult = { clips, scene, cleanup: async () => undefined };

	if (!settings.portraitHeadMaskEnabled) return noop;
	const headMaskApi = window.electronAPI?.headMask;
	if (!headMaskApi) return noop;

	const needsMatte = settings.portraitMode !== "none";

	const targets = collectBakeTargets(clips, needsMatte);
	if (targets.length === 0) return noop;

	const sessionIds: string[] = [];
	const bakedByKey = new Map<
		string,
		{
			bakedVideoPath: string;
			bakedMattePath: string | null;
			segments: MergedBakeSegment[] | null;
		}
	>();

	const cleanup = async () => {
		await Promise.all(sessionIds.map((id) => headMaskApi.cleanupBake(id).catch(() => undefined)));
	};

	try {
		const bakeFps = Math.max(24, Math.min(60, Math.round(fps || 30)));
		const store = useFaceTrackStore.getState();

		for (let tIdx = 0; tIdx < targets.length; tIdx++) {
			signal?.throwIfAborted();
			const target = targets[tIdx];

			let track = await store.loadCached(target.sourcePath);
			if (!track) {
				track = await store.generate(target.sourcePath);
			}
			signal?.throwIfAborted();
			if (!track || track.frames.length === 0 || track.durationSec <= 0) continue;

			const videoW = track.videoWidth || 1280;
			const videoH = track.videoHeight || 720;

			const baseRoi = computeHeadMaskRoi({
				frames: track.frames,
				videoW,
				videoH,
				userScale: settings.portraitHeadMaskScale,
				userOffsetX: settings.portraitHeadMaskOffsetX,
				userOffsetY: settings.portraitHeadMaskOffsetY,
				maxWidth: MAX_WEBCODECS_ROI_WIDTH,
				maxHeight: MAX_WEBCODECS_ROI_HEIGHT,
			});
			if (!baseRoi) continue;
			const config = await probeWebCodecsH264Config(baseRoi.renderW * 2, baseRoi.renderH, bakeFps);
			const roi = config
				? baseRoi
				: resizeHeadMaskRoi(baseRoi, MAX_FALLBACK_ROI_LONG_EDGE, MAX_FALLBACK_ROI_LONG_EDGE);
			const segments =
				config && !target.mattePath
					? computeBakeSegments(target.activeRanges, track.durationSec, bakeFps)
					: null;
			const { renderW, renderH } = roi;
			signal?.throwIfAborted();
			const started = await headMaskApi.startBake({
				sourcePath: target.sourcePath,
				mattePath: target.mattePath,
				width: renderW,
				height: renderH,
				fps: bakeFps,
				inputFormat: config ? "h264-packed" : "rawvideo",
				segments:
					segments?.map((s) => ({ startSec: s.startSec, durationSec: s.durationSec })) ?? null,
				hasAudio: target.hasAudio,
				crop: {
					x: roi.x,
					y: roi.y,
					w: roi.w,
					h: roi.h,
					videoW,
					videoH,
				},
			});

			const sessionId = started.sessionId;
			sessionIds.push(sessionId);
			await renderTargetFrames(
				track,
				roi,
				settings,
				videoW,
				videoH,
				bakeFps,
				segments,
				target.activeRanges,
				config,
				{
					signal,
					write: (data) => headMaskApi.writeFrame(sessionId, data),
					report: (emitted, total) =>
						onProgress?.(
							Math.min(99, Math.round(((tIdx + emitted / total) / targets.length) * 100)),
						),
				},
			);
			signal?.throwIfAborted();
			const finished = await headMaskApi.finishBake(sessionId, false);
			bakedByKey.set(target.key, { ...finished, segments });
		}
		signal?.throwIfAborted();
		onProgress?.(100);

		const clipTimeDeltas = new Map<number, number>();
		const rewrittenClips = clips.map((clip, clipIdx) => {
			const hasWebcam = Boolean(clip.webcamPath);
			const sourcePath = hasWebcam ? clip.webcamPath : clip.screenPath;
			const mattePath = needsMatte && clip.mattePath ? clip.mattePath : null;
			const key = `${sourcePath}::${mattePath ?? ""}`;
			const baked = bakedByKey.get(key);
			if (!baked) return clip;

			if (baked.segments && baked.segments.length > 0) {
				const offset = hasWebcam ? (clip.webcamOffsetSec ?? 0) : 0;
				const clipStart = Math.max(0, (clip.sourceStartSec ?? 0) - offset);
				const seg =
					baked.segments.find(
						(s) => clipStart >= s.startSec - 0.1 && clipStart <= s.endSec + 0.1,
					) ?? baked.segments[0];
				const delta = seg.bakedOffsetSec - seg.startSec;
				if (hasWebcam) {
					return {
						...clip,
						webcamPath: baked.bakedVideoPath,
						webcamOffsetSec: (clip.webcamOffsetSec ?? 0) - delta,
						...(baked.bakedMattePath ? { mattePath: baked.bakedMattePath } : {}),
					};
				}
				clipTimeDeltas.set(clipIdx, delta);
				return {
					...clip,
					screenPath: baked.bakedVideoPath,
					sourceStartSec: Math.max(0, clip.sourceStartSec + delta),
					sourceEndSec: Math.max(0, clip.sourceEndSec + delta),
					...(baked.bakedMattePath ? { mattePath: baked.bakedMattePath } : {}),
				};
			}

			return {
				...clip,
				...(hasWebcam
					? { webcamPath: baked.bakedVideoPath }
					: { screenPath: baked.bakedVideoPath }),
				...(baked.bakedMattePath ? { mattePath: baked.bakedMattePath } : {}),
			};
		});

		const remappedScene = scene
			? remapSceneForBakedClips(scene, rewrittenClips, clipTimeDeltas)
			: undefined;

		return { clips: rewrittenClips, scene: remappedScene, cleanup };
	} catch (err) {
		await cleanup();
		throw err;
	}
}
