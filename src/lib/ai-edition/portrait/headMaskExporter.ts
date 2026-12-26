// High-speed offscreen Three.js head-mask baker for export (MP4 & GIF).
//
// Reads raw RGBA pixels directly from WebGL (`gl.readPixels`, zero CPU PNG encoding),
// batches frames into contiguous buffers, and double-buffers IPC streaming into
// main-process FFmpeg (VideoToolbox hardware encoding on macOS).

import * as THREE from "three";
import type { EditorSettingsSnapshot } from "@/lib/ai-edition/store/editorSettings";
import { useFaceTrackStore } from "@/lib/ai-edition/store/faceTrackStore";
import type { CompositorClipInput } from "@/native/contracts";
import { sampleFaceTrack } from "./faceTrack";
import { applyHeadMaskFrame, createHeadMaskScene } from "./headMaskRenderer";
import { createHeadMaskRig } from "./proceduralHeads";

const MAX_BAKE_LONG_EDGE = 1280;
const FRAMES_PER_IPC_BATCH = 4;

export interface BakeHeadMaskOptions {
	clips: CompositorClipInput[];
	settings: EditorSettingsSnapshot;
	fps: number;
	onProgress?: (percent: number) => void;
	signal?: AbortSignal;
}

export interface BakeHeadMaskResult {
	clips: CompositorClipInput[];
	cleanup: () => Promise<void>;
}

interface BakeTarget {
	key: string;
	sourcePath: string;
	mattePath: string | null;
	field: "webcamPath" | "screenPath";
}

function resolveBakeDimensions(videoW: number, videoH: number): { width: number; height: number } {
	const rawW = videoW > 0 ? videoW : 1280;
	const rawH = videoH > 0 ? videoH : 720;
	const longEdge = Math.max(rawW, rawH);
	const scale = longEdge > MAX_BAKE_LONG_EDGE ? MAX_BAKE_LONG_EDGE / longEdge : 1;
	const width = Math.max(64, Math.round((rawW * scale) / 2) * 2);
	const height = Math.max(64, Math.round((rawH * scale) / 2) * 2);
	return { width, height };
}

/**
 * Bake the virtual head mask into temporary camera/matte video files before
 * handing `clips` to the native compositor. No-op when the feature is disabled.
 */
export async function bakeHeadMaskForExport(
	options: BakeHeadMaskOptions,
): Promise<BakeHeadMaskResult> {
	const { clips, settings, fps, onProgress, signal } = options;
	const noop = { clips, cleanup: async () => undefined };

	if (!settings.portraitHeadMaskEnabled) return noop;
	const headMaskApi = window.electronAPI?.headMask;
	if (!headMaskApi) return noop;

	const needsMatte = settings.portraitMode !== "none";
	const targetsByKey = new Map<string, BakeTarget>();

	for (const clip of clips) {
		const hasWebcam = Boolean(clip.webcamPath);
		const field: "webcamPath" | "screenPath" = hasWebcam ? "webcamPath" : "screenPath";
		const sourcePath = hasWebcam ? clip.webcamPath : clip.screenPath;
		if (!sourcePath) continue;
		const mattePath = needsMatte && clip.mattePath ? clip.mattePath : null;
		const key = `${sourcePath}::${mattePath ?? ""}`;
		if (!targetsByKey.has(key)) {
			targetsByKey.set(key, { key, sourcePath, mattePath, field });
		}
	}

	const targets = Array.from(targetsByKey.values());
	if (targets.length === 0) return noop;

	const sessionIds: string[] = [];
	const bakedByKey = new Map<string, { bakedVideoPath: string; bakedMattePath: string | null }>();

	const cleanup = async () => {
		await Promise.all(sessionIds.map((id) => headMaskApi.cleanupBake(id).catch(() => undefined)));
	};

	try {
		// 20fps head mask overlaid onto 30/60fps video is visually smooth while cutting
		// render + pipe bandwidth by 33-66%.
		const bakeFps = Math.max(15, Math.min(20, Math.round(fps || 20)));
		const store = useFaceTrackStore.getState();

		for (let tIdx = 0; tIdx < targets.length; tIdx++) {
			if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
			const target = targets[tIdx];

			let track = await store.loadCached(target.sourcePath);
			if (!track) {
				track = await store.generate(target.sourcePath);
			}
			if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
			if (!track || track.frames.length === 0 || track.durationSec <= 0) continue;

			const { width, height } = resolveBakeDimensions(track.videoWidth, track.videoHeight);
			const totalFrames = Math.max(1, Math.ceil(track.durationSec * bakeFps));
			const frameBytes = width * height * 4;

			const canvas = document.createElement("canvas");
			canvas.width = width;
			canvas.height = height;

			const renderer = new THREE.WebGLRenderer({
				canvas,
				alpha: true,
				antialias: true,
				premultipliedAlpha: false,
				preserveDrawingBuffer: false,
				powerPreference: "high-performance",
			});
			renderer.setPixelRatio(1);
			renderer.setSize(width, height, false);
			renderer.setClearColor(0x000000, 0);
			renderer.toneMapping = THREE.ACESFilmicToneMapping;
			renderer.toneMappingExposure = 1.08;

			const gl = renderer.getContext();
			const {
				scene,
				camera,
				rigAnchor,
				dispose: disposeScene,
			} = createHeadMaskScene(width, height, renderer);
			const rig = await createHeadMaskRig(
				settings.portraitHeadMaskPreset,
				settings.portraitHeadMaskCustomSrc,
			);
			rigAnchor.add(rig.object);

			let sessionId: string | null = null;
			try {
				const started = await headMaskApi.startBake({
					sourcePath: target.sourcePath,
					mattePath: target.mattePath,
					width,
					height,
					fps: bakeFps,
				});
				sessionId = started.sessionId;
				sessionIds.push(sessionId);

				const videoRect = { x: 0, y: 0, w: width, h: height };
				let pendingWrite: Promise<{ done: boolean }> | null = null;
				let ffmpegDone = false;

				for (
					let batchStart = 0;
					batchStart < totalFrames && !ffmpegDone;
					batchStart += FRAMES_PER_IPC_BATCH
				) {
					if (signal?.aborted) {
						await headMaskApi.finishBake(sessionId, true);
						throw new DOMException("Export cancelled", "AbortError");
					}

					const batchCount = Math.min(FRAMES_PER_IPC_BATCH, totalFrames - batchStart);
					const batchBuf = new Uint8Array(batchCount * frameBytes);

					for (let j = 0; j < batchCount; j++) {
						const frame = batchStart + j;
						const timeSec = frame / bakeFps;
						const sample = sampleFaceTrack(track, timeSec);
						applyHeadMaskFrame({
							rigAnchor,
							rig,
							sample,
							canvasW: width,
							canvasH: height,
							videoRect,
							preset: settings.portraitHeadMaskPreset,
							userScale: settings.portraitHeadMaskScale,
							userOffsetX: settings.portraitHeadMaskOffsetX,
							userOffsetY: settings.portraitHeadMaskOffsetY,
						});
						renderer.render(scene, camera);

						const frameView = batchBuf.subarray(j * frameBytes, (j + 1) * frameBytes);
						gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, frameView);
					}

					// Double-buffer: wait for the previous batch IPC write only after we finished
					// rendering the current batch!
					if (pendingWrite) {
						const prevRes = await pendingWrite;
						if (prevRes?.done) {
							ffmpegDone = true;
							break;
						}
					}

					pendingWrite = headMaskApi.writeFrame(sessionId, batchBuf);

					const targetPct = (tIdx + (batchStart + batchCount) / totalFrames) / targets.length;
					onProgress?.(Math.min(99, Math.round(targetPct * 100)));
				}

				if (pendingWrite) {
					await pendingWrite;
				}

				const finished = await headMaskApi.finishBake(sessionId, false);
				bakedByKey.set(target.key, finished);
			} catch (err) {
				if (sessionId) {
					await headMaskApi.finishBake(sessionId, true).catch(() => undefined);
				}
				throw err;
			} finally {
				rigAnchor.remove(rig.object);
				rig.dispose();
				disposeScene();
				renderer.dispose();
			}
		}

		onProgress?.(100);

		const rewrittenClips = clips.map((clip) => {
			const hasWebcam = Boolean(clip.webcamPath);
			const sourcePath = hasWebcam ? clip.webcamPath : clip.screenPath;
			const mattePath = needsMatte && clip.mattePath ? clip.mattePath : null;
			const key = `${sourcePath}::${mattePath ?? ""}`;
			const baked = bakedByKey.get(key);
			if (!baked) return clip;
			return {
				...clip,
				...(hasWebcam
					? { webcamPath: baked.bakedVideoPath }
					: { screenPath: baked.bakedVideoPath }),
				...(baked.bakedMattePath ? { mattePath: baked.bakedMattePath } : {}),
			};
		});

		return { clips: rewrittenClips, cleanup };
	} catch (err) {
		await cleanup();
		throw err;
	}
}
