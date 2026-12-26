import { toFileUrl } from "@/components/video-editor/projectPersistence";
import {
	eulerFromMatrix4x4,
	FACE_TRACK_VERSION,
	type FaceCandidate,
	type FaceTrackData,
	type RawFaceDetection,
	selectPrimaryFaceIndex,
	smoothFaceTrack,
} from "./faceTrack";

const MEDIAPIPE_WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.34/wasm";
const FACE_LANDMARKER_MODEL_URL =
	"https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

export interface FaceTrackExtractOptions {
	/** Sampling rate in frames per second. Defaults to 15. */
	sampleFps?: number;
	onProgress?: (percent: number) => void;
	signal?: AbortSignal;
}

type FaceLandmarkerInstance = Awaited<
	ReturnType<typeof import("@mediapipe/tasks-vision")["FaceLandmarker"]["createFromOptions"]>
>;

let cachedLandmarkerPromise: Promise<FaceLandmarkerInstance> | null = null;

async function getFaceLandmarker(): Promise<FaceLandmarkerInstance> {
	if (!cachedLandmarkerPromise) {
		cachedLandmarkerPromise = (async () => {
			const vision = await import("@mediapipe/tasks-vision");
			const filesetResolver = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
			const createLandmarker = (delegate: "GPU" | "CPU") =>
				vision.FaceLandmarker.createFromOptions(filesetResolver, {
					baseOptions: { modelAssetPath: FACE_LANDMARKER_MODEL_URL, delegate },
					runningMode: "VIDEO",
					// Keep a second candidate so primary-face selection can follow the speaker.
					numFaces: 2,
					outputFaceBlendshapes: true,
					outputFacialTransformationMatrixes: true,
					minFaceDetectionConfidence: 0.45,
					minFacePresenceConfidence: 0.45,
					minTrackingConfidence: 0.45,
				});
			try {
				return await createLandmarker("GPU");
			} catch {
				return createLandmarker("CPU");
			}
		})().catch((err) => {
			cachedLandmarkerPromise = null;
			throw err;
		});
	}
	return cachedLandmarkerPromise;
}

function computeLandmarkBounds(landmarks: ReadonlyArray<{ x: number; y: number }>): FaceCandidate {
	let minX = 1;
	let maxX = 0;
	let minY = 1;
	let maxY = 0;
	for (const pt of landmarks) {
		if (pt.x < minX) minX = pt.x;
		if (pt.x > maxX) maxX = pt.x;
		if (pt.y < minY) minY = pt.y;
		if (pt.y > maxY) maxY = pt.y;
	}
	return {
		cx: (minX + maxX) * 0.5,
		cy: (minY + maxY) * 0.5,
		width: Math.max(0.01, maxX - minX),
		height: Math.max(0.01, maxY - minY),
	};
}

function parseDetection(
	result: ReturnType<FaceLandmarkerInstance["detectForVideo"]>,
	t: number,
	prevCenter: { cx: number; cy: number } | null,
): { detection: RawFaceDetection | null; nextCenter: { cx: number; cy: number } | null } {
	if (!result.faceLandmarks || result.faceLandmarks.length === 0) {
		return { detection: null, nextCenter: prevCenter };
	}
	const candidates = result.faceLandmarks.map((lm) => computeLandmarkBounds(lm));
	const idx = selectPrimaryFaceIndex(candidates, prevCenter);
	const primary = candidates[idx];
	const nextCenter = { cx: primary.cx, cy: primary.cy };

	const matrix = result.facialTransformationMatrixes?.[idx]?.data;
	const euler = matrix ? eulerFromMatrix4x4(matrix) : { pitch: 0, yaw: 0, roll: 0 };

	const blendshapes: Record<string, number> = {};
	const categories = result.faceBlendshapes?.[idx]?.categories ?? [];
	for (const cat of categories) {
		if (cat.score >= 0.005) {
			blendshapes[cat.categoryName] = cat.score;
		}
	}

	return {
		detection: {
			t,
			cx: primary.cx,
			cy: primary.cy,
			scale: primary.width,
			pitch: euler.pitch,
			yaw: euler.yaw,
			roll: euler.roll,
			blendshapes,
		},
		nextCenter,
	};
}

// MediaPipe VIDEO mode requires strictly monotonically increasing timestamps across ALL calls
// on the shared landmarker instance. Keep a monotonic cursor across runs.
let globalMonotonicTsMs = 0;

function nextMonotonicTsMs(desiredMs: number): number {
	const ts = Math.max(globalMonotonicTsMs + 1, Math.round(desiredMs));
	globalMonotonicTsMs = ts;
	return ts;
}

function seekVideo(video: HTMLVideoElement, timeSec: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new DOMException("Face tracking cancelled", "AbortError"));
			return;
		}
		if (Math.abs(video.currentTime - timeSec) < 0.002 && video.readyState >= 2) {
			resolve();
			return;
		}
		const cleanup = () => {
			video.removeEventListener("seeked", onSeeked);
			video.removeEventListener("error", onError);
			signal?.removeEventListener("abort", onAbort);
		};
		const onSeeked = () => {
			cleanup();
			resolve();
		};
		const onError = () => {
			cleanup();
			reject(new Error("Failed to decode video frame for face tracking."));
		};
		const onAbort = () => {
			cleanup();
			reject(new DOMException("Face tracking cancelled", "AbortError"));
		};
		video.addEventListener("seeked", onSeeked, { once: true });
		video.addEventListener("error", onError, { once: true });
		signal?.addEventListener("abort", onAbort, { once: true });
		video.currentTime = timeSec;
	});
}

function loadVideoMetadata(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) {
			resolve();
			return;
		}
		const cleanup = () => {
			video.removeEventListener("loadedmetadata", onLoaded);
			video.removeEventListener("error", onError);
			signal?.removeEventListener("abort", onAbort);
		};
		const onLoaded = () => {
			cleanup();
			resolve();
		};
		const onError = () => {
			cleanup();
			reject(new Error("Failed to load video metadata for face tracking."));
		};
		const onAbort = () => {
			cleanup();
			reject(new DOMException("Face tracking cancelled", "AbortError"));
		};
		video.addEventListener("loadedmetadata", onLoaded, { once: true });
		video.addEventListener("error", onError, { once: true });
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Run offline MediaPipe Face Landmarker over a local video file and produce a
 * smoothed, cacheable {@link FaceTrackData} trajectory.
 */
export async function extractFaceTrackFromVideo(
	sourcePath: string,
	options: FaceTrackExtractOptions = {},
): Promise<FaceTrackData> {
	const { sampleFps = 15, onProgress, signal } = options;
	onProgress?.(2);

	const extractApi = window.electronAPI?.headMask?.extractSampleFrames;

	// Load MediaPipe while FFmpeg extracts the sampled frames.
	if (extractApi) {
		const [landmarker, extracted] = await Promise.all([
			getFaceLandmarker(),
			extractApi({ sourcePath, fps: sampleFps, maxWidth: 256 }),
		]);
		if (signal?.aborted) throw new DOMException("Face tracking cancelled", "AbortError");
		onProgress?.(25);

		const { frames: jpegFrames, fps, videoWidth, videoHeight, durationSec } = extracted;
		if (jpegFrames.length === 0) {
			onProgress?.(100);
			return {
				version: FACE_TRACK_VERSION,
				sourcePath,
				fps,
				durationSec,
				videoWidth,
				videoHeight,
				frames: [],
			};
		}

		const samples: Array<{ t: number; detection: RawFaceDetection | null }> = [];
		let prevCenter: { cx: number; cy: number } | null = null;
		const batchSize = 12;

		const decodeBatch = (from: number) => {
			const to = Math.min(jpegFrames.length, from + batchSize);
			return Promise.all(
				jpegFrames.slice(from, to).map((bytes) => {
					const copy = new Uint8Array(bytes.byteLength);
					copy.set(bytes);
					return createImageBitmap(new Blob([copy], { type: "image/jpeg" }));
				}),
			);
		};

		// Decode the next batch while MediaPipe processes the current one.
		let nextBitmapsPromise: Promise<ImageBitmap[]> | null = decodeBatch(0);

		for (let start = 0; start < jpegFrames.length; start += batchSize) {
			if (signal?.aborted) {
				if (nextBitmapsPromise) {
					void nextBitmapsPromise.then((bms) => {
						for (const bm of bms) bm.close();
					});
				}
				throw new DOMException("Face tracking cancelled", "AbortError");
			}
			const end = Math.min(jpegFrames.length, start + batchSize);
			const bitmaps = await (nextBitmapsPromise ?? decodeBatch(start));
			nextBitmapsPromise = end < jpegFrames.length ? decodeBatch(end) : null;

			for (let j = 0; j < bitmaps.length; j++) {
				const bitmap = bitmaps[j];
				const frameIdx = start + j;
				const t = frameIdx / fps;
				try {
					const tsMs = nextMonotonicTsMs(globalMonotonicTsMs + Math.round(1000 / fps));
					const result = landmarker.detectForVideo(bitmap, tsMs);
					const parsed = parseDetection(result, t, prevCenter);
					prevCenter = parsed.nextCenter;
					samples.push({ t, detection: parsed.detection });
				} finally {
					bitmap.close();
				}
			}

			const pct = 25 + Math.round((end / jpegFrames.length) * 73);
			onProgress?.(Math.min(98, pct));
		}

		const frames = smoothFaceTrack(samples);
		onProgress?.(100);
		return {
			version: FACE_TRACK_VERSION,
			sourcePath,
			fps,
			durationSec,
			videoWidth,
			videoHeight,
			frames,
		};
	}

	// Fallback path (browser without Electron FFmpeg): downscale onto a 320px canvas.
	const landmarker = await getFaceLandmarker();
	if (signal?.aborted) throw new DOMException("Face tracking cancelled", "AbortError");
	onProgress?.(8);

	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	video.crossOrigin = "anonymous";
	video.src = toFileUrl(sourcePath);

	try {
		await loadVideoMetadata(video, signal);
		const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
		const videoWidth = video.videoWidth || 1280;
		const videoHeight = video.videoHeight || 720;
		if (durationSec <= 0) {
			return {
				version: FACE_TRACK_VERSION,
				sourcePath,
				fps: sampleFps,
				durationSec: 0,
				videoWidth,
				videoHeight,
				frames: [],
			};
		}

		const smallW = Math.min(320, videoWidth);
		const smallH = Math.max(2, Math.round((videoHeight / videoWidth) * smallW));
		const smallCanvas = document.createElement("canvas");
		smallCanvas.width = smallW;
		smallCanvas.height = smallH;
		const ctx = smallCanvas.getContext("2d");

		const stepSec = 1 / Math.max(4, Math.min(20, sampleFps));
		const totalSteps = Math.max(1, Math.ceil(durationSec / stepSec));
		const samples: Array<{ t: number; detection: RawFaceDetection | null }> = [];
		let prevCenter: { cx: number; cy: number } | null = null;

		for (let i = 0; i <= totalSteps; i++) {
			if (signal?.aborted) throw new DOMException("Face tracking cancelled", "AbortError");
			const t = Math.min(durationSec - 0.001, i * stepSec);
			await seekVideo(video, Math.max(0, t), signal);

			if (ctx) ctx.drawImage(video, 0, 0, smallW, smallH);
			const tsMs = nextMonotonicTsMs(globalMonotonicTsMs + Math.round(stepSec * 1000));
			const result = landmarker.detectForVideo(ctx ? smallCanvas : video, tsMs);
			const parsed = parseDetection(result, t, prevCenter);
			prevCenter = parsed.nextCenter;
			samples.push({ t, detection: parsed.detection });

			const pct = 10 + Math.round((i / totalSteps) * 88);
			onProgress?.(Math.min(98, pct));
		}

		const frames = smoothFaceTrack(samples);
		onProgress?.(100);
		return {
			version: FACE_TRACK_VERSION,
			sourcePath,
			fps: sampleFps,
			durationSec,
			videoWidth,
			videoHeight,
			frames,
		};
	} finally {
		video.pause();
		video.removeAttribute("src");
		video.load();
	}
}
