// Shared Three.js scene setup, studio IBL lighting, and face-pose transform math
// used by BOTH the live preview (`VirtualHeadMaskCanvas`) and the deterministic
// export baker (`headMaskExporter`). Single source of truth so preview and
// exported MP4/GIF match 100% frame-for-frame.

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
