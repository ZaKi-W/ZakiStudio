// Transparent Three.js WebGL overlay that renders the virtual 3D/2D head mask
// synchronized to the underlying camera/talking-head <video> element at 60fps.

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { type FaceTrackData, sampleFaceTrack } from "@/lib/ai-edition/portrait/faceTrack";
import type { HeadMaskPresetId } from "@/lib/ai-edition/portrait/headMaskConfig";
import {
	applyHeadMaskFrame,
	computeVideoContentRect,
	createHeadMaskScene,
} from "@/lib/ai-edition/portrait/headMaskRenderer";
import { createHeadMaskRig, type HeadMaskRig } from "@/lib/ai-edition/portrait/proceduralHeads";

interface VirtualHeadMaskCanvasProps {
	videoEl: HTMLVideoElement;
	track: FaceTrackData;
	preset: HeadMaskPresetId;
	customSrc: string;
	scale: number;
	offsetX: number;
	offsetY: number;
	className?: string;
	style?: React.CSSProperties;
}

export function VirtualHeadMaskCanvas({
	videoEl,
	track,
	preset,
	customSrc,
	scale,
	offsetX,
	offsetY,
	className,
	style,
}: VirtualHeadMaskCanvasProps) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const paramsRef = useRef({ track, scale, offsetX, offsetY, objectFit: style?.objectFit });
	paramsRef.current = { track, scale, offsetX, offsetY, objectFit: style?.objectFit };

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;

		let renderer: THREE.WebGLRenderer;
		try {
			renderer = new THREE.WebGLRenderer({
				canvas,
				alpha: true,
				antialias: true,
				powerPreference: "high-performance",
			});
		} catch {
			return;
		}
		renderer.setClearColor(0x000000, 0);
		renderer.toneMapping = THREE.ACESFilmicToneMapping;
		renderer.toneMappingExposure = 1.08;

		const {
			scene,
			camera,
			rigAnchor,
			resize,
			dispose: disposeScene,
		} = createHeadMaskScene(2, 2, renderer);

		let rig: HeadMaskRig | null = null;
		let disposed = false;

		void createHeadMaskRig(preset, customSrc).then((loaded) => {
			if (disposed) {
				loaded.dispose();
				return;
			}
			rig = loaded;
			rigAnchor.add(loaded.object);
		});

		let rafId = 0;
		let lastW = 0;
		let lastH = 0;

		const renderFrame = () => {
			if (disposed) return;
			rafId = window.requestAnimationFrame(renderFrame);

			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			const cssW = canvas.clientWidth || videoEl.clientWidth || 320;
			const cssH = canvas.clientHeight || videoEl.clientHeight || 180;
			if (cssW !== lastW || cssH !== lastH) {
				lastW = cssW;
				lastH = cssH;
				renderer.setPixelRatio(dpr);
				renderer.setSize(cssW, cssH, false);
				resize(cssW, cssH);
			}

			if (!rig) {
				renderer.clear();
				return;
			}

			const {
				track: activeTrack,
				scale: userScale,
				offsetX: userOffsetX,
				offsetY: userOffsetY,
				objectFit,
			} = paramsRef.current;

			const sample = sampleFaceTrack(activeTrack, videoEl.currentTime);
			const videoW = videoEl.videoWidth || activeTrack.videoWidth || cssW;
			const videoH = videoEl.videoHeight || activeTrack.videoHeight || cssH;
			const videoRect = computeVideoContentRect(cssW, cssH, videoW, videoH, objectFit);

			applyHeadMaskFrame({
				rigAnchor,
				rig,
				sample,
				canvasW: cssW,
				canvasH: cssH,
				videoRect,
				preset,
				userScale,
				userOffsetX,
				userOffsetY,
			});

			renderer.render(scene, camera);
		};

		rafId = window.requestAnimationFrame(renderFrame);

		return () => {
			disposed = true;
			window.cancelAnimationFrame(rafId);
			if (rig) {
				rigAnchor.remove(rig.object);
				rig.dispose();
				rig = null;
			}
			disposeScene();
			renderer.dispose();
		};
	}, [videoEl, preset, customSrc]);

	return (
		<canvas
			ref={canvasRef}
			className={className}
			data-testid="virtual-head-mask-canvas"
			style={{
				position: "absolute",
				top: 0,
				left: 0,
				width: "100%",
				height: "100%",
				pointerEvents: "none",
				...style,
			}}
		/>
	);
}
