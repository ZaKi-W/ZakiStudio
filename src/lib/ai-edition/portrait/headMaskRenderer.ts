// Shared scene setup and face transforms for preview and export.

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { FaceTrackFrame } from "./faceTrack";
import type { HeadMaskPresetId } from "./headMaskConfig";
import type { HeadMaskRig } from "./proceduralHeads";

export interface VideoContentRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * Compute the rendered video content rectangle inside a viewport/canvas
 * according to CSS `object-fit` (`contain` vs `cover`).
 */
export function computeVideoContentRect(
	canvasW: number,
	canvasH: number,
	videoW: number,
	videoH: number,
	objectFit: string | undefined,
): VideoContentRect {
	if (videoW <= 0 || videoH <= 0 || canvasW <= 0 || canvasH <= 0) {
		return { x: 0, y: 0, w: canvasW, h: canvasH };
	}
	const videoAspect = videoW / videoH;
	const canvasAspect = canvasW / canvasH;
	const isContain = objectFit === "contain";

	if (isContain ? videoAspect > canvasAspect : videoAspect < canvasAspect) {
		const w = canvasW;
		const h = canvasW / videoAspect;
		return { x: 0, y: (canvasH - h) * 0.5, w, h };
	}
	const h = canvasH;
	const w = canvasH * videoAspect;
	return { x: (canvasW - w) * 0.5, y: 0, w, h };
}

/** The camera uses source pixels. Only the WebGL buffer uses the encoder dimensions. */
export interface HeadMaskRoiBounds extends VideoContentRect {
	renderW: number;
	renderH: number;
}

/** Reuse an even-aligned source crop when changing encoder limits. */
export function resizeHeadMaskRoi(
	{ x, y, w, h }: VideoContentRect,
	maxWidth: number,
	maxHeight: number,
): HeadMaskRoiBounds {
	const scale = Math.min(1, maxWidth / w, maxHeight / h);
	const renderSize = (size: number, limit: number) =>
		Math.max(64, Math.min(Math.round((size * scale) / 2), Math.floor(limit / 2)) * 2);
	return { x, y, w, h, renderW: renderSize(w, maxWidth), renderH: renderSize(h, maxHeight) };
}

/** Bound the visible head poses in source pixels, aligned for chroma subsampling. */
export function computeHeadMaskRoi(options: {
	frames: readonly FaceTrackFrame[];
	videoW: number;
	videoH: number;
	userScale: number;
	userOffsetX: number;
	userOffsetY: number;
	maxWidth?: number;
	maxHeight?: number;
}): HeadMaskRoiBounds | null {
	const {
		frames,
		videoW,
		videoH,
		userScale,
		userOffsetX,
		userOffsetY,
		maxWidth = 960,
		maxHeight = 960,
	} = options;
	if (videoW <= 0 || videoH <= 0) return null;

	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (const frame of frames) {
		if (frame.visibility <= 0.01) continue;
		const facePx = frame.scale * videoW;
		const cx = frame.cx * videoW + userOffsetX * facePx;
		const cy = frame.cy * videoH + userOffsetY * facePx;
		// Leave room for rotation and accessories.
		const half = facePx * userScale * 0.95;
		if (cx - half < minX) minX = cx - half;
		if (cx + half > maxX) maxX = cx + half;
		if (cy - half < minY) minY = cy - half;
		if (cy + half > maxY) maxY = cy + half;
	}

	if (!Number.isFinite(minX)) return null;

	const x = Math.max(0, Math.floor(minX / 2) * 2);
	const y = Math.max(0, Math.floor(minY / 2) * 2);
	const right = Math.min(Math.floor(videoW / 2), Math.ceil(maxX / 2)) * 2;
	const bottom = Math.min(Math.floor(videoH / 2), Math.ceil(maxY / 2)) * 2;
	if (x >= right || y >= bottom) return null;

	return resizeHeadMaskRoi({ x, y, w: right - x, h: bottom - y }, maxWidth, maxHeight);
}

export interface HeadMaskSceneHandle {
	scene: THREE.Scene;
	camera: THREE.OrthographicCamera;
	rigAnchor: THREE.Group;
	resize: (width: number, height: number) => void;
	dispose: () => void;
}

/**
 * Build the orthographic Three.js scene + soft Memoji-style studio lighting
 * (including a subtle procedural RoomEnvironment IBL when a renderer is passed).
 */
export function createHeadMaskScene(
	width: number,
	height: number,
	renderer?: THREE.WebGLRenderer,
): HeadMaskSceneHandle {
	const scene = new THREE.Scene();
	const camera = new THREE.OrthographicCamera(
		-width * 0.5,
		width * 0.5,
		height * 0.5,
		-height * 0.5,
		-2000,
		2000,
	);
	camera.position.set(0, 0, 1000);

	// Procedural studio softbox IBL gives matte/ceramic clay depth like Apple Memoji.
	let envRenderTarget: THREE.WebGLRenderTarget | null = null;
	if (renderer) {
		try {
			const pmrem = new THREE.PMREMGenerator(renderer);
			const roomEnv = new RoomEnvironment();
			envRenderTarget = pmrem.fromScene(roomEnv, 0.04);
			scene.environment = envRenderTarget.texture;
			scene.environmentIntensity = 0.5;
			roomEnv.dispose();
			pmrem.dispose();
		} catch {
			// Safe fallback to directional + hemisphere lights only.
		}
	}

	// Warm 3-point studio lighting (key + sky/bounce hemisphere + soft cool rim)
	const hemi = new THREE.HemisphereLight(0xfffcf5, 0x8b95a5, 0.95);
	scene.add(hemi);
	const keyLight = new THREE.DirectionalLight(0xfff5e8, 1.05);
	keyLight.position.set(280, 420, 720);
	scene.add(keyLight);
	const fillLight = new THREE.DirectionalLight(0xe0e7ff, 0.42);
	fillLight.position.set(-360, 120, 450);
	scene.add(fillLight);
	const rimLight = new THREE.DirectionalLight(0xc7d2fe, 0.48);
	rimLight.position.set(-350, 260, -320);
	scene.add(rimLight);

	const rigAnchor = new THREE.Group();
	scene.add(rigAnchor);

	return {
		scene,
		camera,
		rigAnchor,
		resize(w: number, h: number) {
			camera.left = -w * 0.5;
			camera.right = w * 0.5;
			camera.top = h * 0.5;
			camera.bottom = -h * 0.5;
			camera.updateProjectionMatrix();
		},
		dispose() {
			scene.environment = null;
			envRenderTarget?.dispose();
			envRenderTarget = null;
		},
	};
}

export interface ApplyHeadMaskFrameParams {
	rigAnchor: THREE.Group;
	rig: HeadMaskRig;
	sample: FaceTrackFrame | null;
	canvasW: number;
	canvasH: number;
	videoRect: VideoContentRect;
	preset: HeadMaskPresetId;
	userScale: number;
	userOffsetX: number;
	userOffsetY: number;
}

/**
 * Apply one sampled face-tracking frame to the Three.js rig anchor + blendshapes.
 * Returns true if the head mask is visible on this frame.
 */
export function applyHeadMaskFrame(params: ApplyHeadMaskFrameParams): boolean {
	const {
		rigAnchor,
		rig,
		sample,
		canvasW,
		canvasH,
		videoRect,
		userScale,
		userOffsetX,
		userOffsetY,
	} = params;

	if (!sample || sample.visibility <= 0.01) {
		rigAnchor.visible = false;
		return false;
	}

	const facePx = sample.scale * videoRect.w;
	const screenX = videoRect.x + sample.cx * videoRect.w + userOffsetX * facePx;
	const screenY = videoRect.y + sample.cy * videoRect.h + userOffsetY * facePx;

	rigAnchor.visible = true;
	rigAnchor.position.set(screenX - canvasW * 0.5, canvasH * 0.5 - screenY, 0);
	const finalScale = facePx * userScale * sample.visibility;
	rigAnchor.scale.setScalar(Math.max(1, finalScale));

	rigAnchor.rotation.set(sample.pitch, sample.yaw, -sample.roll, "YXZ");

	rig.applyBlendshapes(sample.blendshapes);
	return true;
}
