// Synchronize the transparent 3D overlay to the underlying video.

import { useEffect, useLayoutEffect, useRef } from "react";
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
	const objectFit = style?.objectFit;
	const paramsRef = useRef({ track, scale, offsetX, offsetY, objectFit });
	useLayoutEffect(() => {
		paramsRef.current = { track, scale, offsetX, offsetY, objectFit };
	}, [track, scale, offsetX, offsetY, objectFit]);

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

		let view = createHeadMaskScene(2, 2, renderer);

		let rig: HeadMaskRig | null = null;
		let disposed = false;

		void createHeadMaskRig(preset, customSrc).then((loaded) => {
			if (disposed) {
				loaded.dispose();
				return;
			}
			rig = loaded;
			view.rigAnchor.add(loaded.object);
		});

		let rafId = 0;
		let lastW = 0;
		let lastH = 0;
		let lastDpr = 0;
		let lastFrame: {
			params: typeof paramsRef.current;
			time: number;
			videoW: number;
			videoH: number;
		} | null = null;

		const restore = () => {
			// The environment texture and the last visible frame were lost with the context.
			view.dispose();
			view = createHeadMaskScene(lastW || 2, lastH || 2, renderer);
			if (rig) view.rigAnchor.add(rig.object);
			lastFrame = null;
		};
		canvas.addEventListener("webglcontextrestored", restore);

		const renderFrame = () => {
			if (disposed) return;
			rafId = window.requestAnimationFrame(renderFrame);

			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			const cssW = canvas.clientWidth || videoEl.clientWidth || 320;
			const cssH = canvas.clientHeight || videoEl.clientHeight || 180;
			if (cssW !== lastW || cssH !== lastH || dpr !== lastDpr) {
				lastW = cssW;
				lastH = cssH;
				lastDpr = dpr;
				lastFrame = null;
				renderer.setPixelRatio(dpr);
				renderer.setSize(cssW, cssH, false);
				view.resize(cssW, cssH);
			}

			if (!rig) {
				renderer.clear();
				return;
			}

			const params = paramsRef.current;
			const time = videoEl.currentTime;
			const videoW = videoEl.videoWidth || params.track.videoWidth || cssW;
			const videoH = videoEl.videoHeight || params.track.videoHeight || cssH;
			if (
				lastFrame?.params === params &&
				lastFrame.time === time &&
				lastFrame.videoW === videoW &&
				lastFrame.videoH === videoH
			)
				return;

			applyHeadMaskFrame({
				rigAnchor: view.rigAnchor,
				rig,
				sample: sampleFaceTrack(params.track, time),
				canvasW: cssW,
				canvasH: cssH,
				videoRect: computeVideoContentRect(cssW, cssH, videoW, videoH, params.objectFit),
				preset,
				userScale: params.scale,
				userOffsetX: params.offsetX,
				userOffsetY: params.offsetY,
			});

			renderer.render(view.scene, view.camera);
			lastFrame = { params, time, videoW, videoH };
		};

		rafId = window.requestAnimationFrame(renderFrame);

		return () => {
			disposed = true;
			window.cancelAnimationFrame(rafId);
			canvas.removeEventListener("webglcontextrestored", restore);
			if (rig) {
				view.rigAnchor.remove(rig.object);
				rig.dispose();
				rig = null;
			}
			view.dispose();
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
