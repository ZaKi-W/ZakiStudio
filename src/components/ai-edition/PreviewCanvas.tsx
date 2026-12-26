// Hosts the browser-decoded screen/webcam videos plus interactive DOM overlays
// (zoom gimbal, annotations, webcam drag). Keeping media presentation in the
// renderer avoids native full-frame RGBA readback + Electron IPC; export keeps
// its independent high-fidelity compositor.
//
// Architecture (matches the legacy `compositeLayout.computeCompositeLayout`,
// which this file uses to position both visible media and interactive hitboxes):
//   .previewFrame           → frame (wallpaper bg; never receives padding
//                             from the slider directly).
//   .screenStage            → sizes/positions the zoom/annotation overlays by
//                             the composite-layout math (PiP/dual/stack/no-cam)
//                             and displays the screen <video> directly.
//   .webcamSlot             → drag-to-reposition hitbox for the webcam PiP,
//                             positioned by the same math with its own <video>.
//
// The composite layout is computed from `.previewFrame`'s actual rendered
// size (via ResizeObserver), so the camera + screen both resize correctly
// as the user resizes the workbench.

import type { PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	type CameraFullscreenRegion,
	type CropRegion,
	DEFAULT_CROP_REGION,
	type WebcamLayoutPreset,
	type WebcamMaskShape,
	type ZoomFocus,
} from "@/components/video-editor/types";
import { useScopedT } from "@/contexts/I18nContext";
import { resolveAspectRatioValue } from "@/lib/ai-edition/document/outputFormat";
import { portraitSource } from "@/lib/ai-edition/portrait/source";
import type {
	AxcutAnnotationRegion,
	AxcutCameraTrack,
	AxcutClip,
	AxcutTrimRange,
	AxcutZoomRegion,
} from "@/lib/ai-edition/schema";
import type { EditorSettingsSnapshot } from "@/lib/ai-edition/store/editorSettings";
import { usePreviewPerformancePolicy } from "@/lib/ai-edition/store/previewPerformance";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import {
	useEditorSettingsActions,
	useEditorSettingsValue,
} from "@/lib/ai-edition/store/useEditorSettings";
import type { MosaicRegion } from "@/lib/ai-edition/timeline/mosaic";
import { createPlaybackClockRef } from "@/lib/ai-edition/timeline/playback-clock";
import {
	findActivePreparedSpeedRegion,
	prepareSpeedRegions,
	type SpeedRegion,
} from "@/lib/ai-edition/timeline/speed";
import {
	buildTilt3DCssTransform,
	evaluateTilt3DAt,
	type Tilt3DRegion,
} from "@/lib/ai-edition/timeline/tilt3d";
import {
	createVirtualTimelineIndex,
	locateVirtualPositionIndexed,
} from "@/lib/ai-edition/timeline/virtual-preview";
import { effectiveZoomFocusMode } from "@/lib/ai-edition/timeline/zoom-focus-mode";
import {
	computeCameraFullscreenRect,
	computeCompositeLayout,
	type WebcamCompositeLayout,
} from "@/lib/compositeLayout";
import { classifyWallpaper, resolveImageWallpaperUrl } from "@/lib/wallpaper";
import { getCssClipPath } from "@/lib/webcamMaskShapes";
import {
	computePreparedCameraFullscreenProgress,
	prepareCameraFullscreenRegions,
} from "@/lib/zoomMath/cameraFullscreenUtils";
import { clamp, clamp01 } from "@/utils/math";
import { AnnotationLayer } from "./AnnotationLayer";
import { CaptionsOverlay } from "./CaptionsOverlay";
import { MosaicOverlay } from "./MosaicOverlay";
import { NativeCompositorOverlay } from "./NativeCompositorOverlay";
import styles from "./NewEditorShell.module.css";
import { usePortraitPreview } from "./usePortraitPreview";
import { type VideoSource, VirtualPreview } from "./VirtualPreview";
import { WebcamOverlay } from "./WebcamOverlay";
import { ZoomFocusOverlay } from "./ZoomFocusOverlay";

type BlurData = NonNullable<AxcutAnnotationRegion["blurData"]>;

interface PreviewCanvasProps {
	videoSources: VideoSource[];
	clips: AxcutClip[];
	zoomRegions?: AxcutZoomRegion[];
	speedRegions?: SpeedRegion[];
	cameraFullscreenRegions?: CameraFullscreenRegion[];
	tilt3DRegions?: Tilt3DRegion[];
	mosaicRegions?: MosaicRegion[];
	selectedMosaicId?: string | null;
	onSelectMosaic?: (id: string) => void;
	onMosaicRectChange?: (
		id: string,
		patch: { x: number; y: number; width: number; height: number },
	) => void;
	onMosaicCommit?: () => void;
	trimRanges?: AxcutTrimRange[];
	selectedZoomRegionId?: string | null;
	onZoomFocusChange?: (id: string, focus: ZoomFocus) => void;
	onZoomFocusCommit?: () => void;
	annotationRegions?: AxcutAnnotationRegion[];
	selectedAnnotationId?: string | null;
	onSelectAnnotation?: (id: string) => void;
	onAnnotationPositionChange?: (id: string, position: { x: number; y: number }) => void;
	onAnnotationRectChange?: (
		id: string,
		patch: {
			position: { x: number; y: number };
			size: { width: number; height: number };
		},
	) => void;
	onAnnotationBlurDataChange?: (id: string, blurData: BlurData) => void;
	onAnnotationCommit?: () => void;
	seekTarget: { timeSec: number; requestId: number } | null;
	onTimeChange: (sec: number) => void;
	onSeek: (sec: number) => void;
	onLoadedMetadata: (sec: number, assetId: string) => void;
	onVideoElement: (el: HTMLVideoElement | null) => void;
	/** Receives the id of the asset whose <video> failed — the caller decides per
	 *  source whether anything is left to render (see Preview.tsx). */
	onVideoError?: (assetId: string) => void;
}

// ponytail: fallback only — used until the active source's <video> reports
// its real intrinsic size via onLoadedMetadata. Nothing in the import/record
// pipeline ever probes/stores a recording's actual resolution (AxcutAsset's
// `video.width/height` is never populated), so without this the composite
// layout always assumed 16:9 regardless of the real capture — a recording at
// any other aspect then letterboxed a SECOND time inside its own screenRect
// (the <video> contain-fits its true ratio within a box sized for the wrong
// one), on top of the intentional `settings.padding` margin.
const SCREEN_SOURCE_SIZE = { width: 1920, height: 1080 };
// ponytail: live preview defaults until the camera <video> reports its real
// dimensions via loadedmetadata. 4:3 is the legacy default — typical webcams
// capture at 1.33, and using a 16:9 default collapses vertical-stack to a
// degenerate full-bleed camera with 0px screen height.
const WEBCAM_SOURCE_SIZE = { width: 960, height: 720 };

export function PreviewCanvas(props: PreviewCanvasProps) {
	const te = useScopedT("editor");
	const settings = useEditorSettingsValue((value) => value);
	const { setLive, commit } = useEditorSettingsActions();
	const previewPolicy = usePreviewPerformancePolicy();
	// Captions are derived from the transcript, not passed down as regions — the
	// preview reads them from the same façade the inspector writes to.
	const document = useProjectStore((s) => s.document);
	const assets = document?.assets ?? [];
	const virtualTimelineIndex = useMemo(
		() => createVirtualTimelineIndex(props.clips),
		[props.clips],
	);
	const clipById = useMemo(
		() => new Map(props.clips.map((clip) => [clip.id, clip])),
		[props.clips],
	);
	const assetById = useMemo(() => new Map(assets.map((asset) => [asset.id, asset])), [assets]);
	// Subscribe to the identity of the active clip, not the numeric playhead.
	// Zustand still checks the store on each transport update, but Object.is keeps
	// this large component asleep until playback actually crosses a clip boundary.
	// Within a clip, media/camera/annotation/full-camera presentation is driven by
	// PlaybackClockRef without a React round trip.
	const selectActiveClipId = useCallback(
		(state: ReturnType<typeof useProjectStore.getState>) =>
			locateVirtualPositionIndexed(virtualTimelineIndex, state.currentTimeSec)?.clip.id ?? null,
		[virtualTimelineIndex],
	);
	const activeClipId = useProjectStore(selectActiveClipId);
	// Reading imperatively is intentional. `activeClipId` above is the render
	// boundary, so every render caused by a seek across a clip sees the exact
	// store time that selected that clip, while same-clip ticks stay outside React.
	const structuralTimeSec = useProjectStore.getState().currentTimeSec;
	const frameRef = useRef<HTMLDivElement | null>(null);
	const screenStageRef = useRef<HTMLDivElement | null>(null);
	const webcamSlotRef = useRef<HTMLDivElement | null>(null);
	// One clock per mounted canvas, shared between the screen preview (writer)
	// and the webcam overlay (reader) — see playback-clock.ts.
	const clockRefHolder = useRef<ReturnType<typeof createPlaybackClockRef>>();
	if (!clockRefHolder.current) clockRefHolder.current = createPlaybackClockRef();
	const clockRef = clockRefHolder.current;
	// Real dimensions of the active source, from the <video>'s own
	// onLoadedMetadata (videoWidth/videoHeight) — null until the first source
	// loads, then falls back to SCREEN_SOURCE_SIZE.
	const [screenNativeSize, setScreenNativeSize] = useState<{
		width: number;
		height: number;
	} | null>(null);
	// ponytail: contain-fit the frame within its wrapper ourselves. CSS
	// `aspect-ratio` + `width: 100%` + `max-height: 100%` only clamps height —
	// it never shrinks width back down to match, so portrait ratios (9:16 etc)
	// silently overflowed/stretched instead of fitting. Measuring the parent
	// (not the frame, which we're about to size) lets us compute an explicit
	// pixel box that actually respects the ratio on both axes.
	const [containerSize, setContainerSize] = useState({ width: 1280, height: 720 });
	// ponytail: StrictMode's dev-only mount→cleanup→remount double-invoke
	// creates a fresh ResizeObserver, disconnects it, then creates ANOTHER
	// fresh one observing the same element in the same tick. Chromium
	// silently drops all FUTURE notifications for that element when this
	// exact disconnect-then-immediately-recreate pattern happens (confirmed
	// live: a raw counter in the callback never incremented past the initial
	// synchronous calls, even across a real viewport resize) — the frame
	// would freeze at its first-paint size and never resize again. Holding
	// the observer instance in a ref (surviving the double-invoke, since
	// only the effect body reruns) and just toggling observe/unobserve on it
	// avoids ever recreating the instance, which sidesteps the bug.
	const containerObserverRef = useRef<ResizeObserver | null>(null);

	useEffect(() => {
		const el = frameRef.current?.parentElement;
		if (!el) return;
		// ponytail: measure the parent's content box, not its border box —
		// clientWidth/clientHeight include any padding, and sizing the frame to
		// the full padded box while it's centered in the smaller content area
		// pushed it past the padding edge, where overflow:hidden clipped the
		// video. The parent (.previewWrap) is currently zero-padding, but
		// subtracting computed padding keeps this correct if that ever changes.
		const update = () => {
			const cs = getComputedStyle(el);
			const paddingX = Number.parseFloat(cs.paddingLeft) + Number.parseFloat(cs.paddingRight);
			const paddingY = Number.parseFloat(cs.paddingTop) + Number.parseFloat(cs.paddingBottom);
			setContainerSize({
				width: (el.clientWidth || 1280) - (Number.isFinite(paddingX) ? paddingX : 0),
				height: (el.clientHeight || 720) - (Number.isFinite(paddingY) ? paddingY : 0),
			});
		};
		update();
		if (typeof ResizeObserver === "undefined") return;
		if (!containerObserverRef.current) {
			containerObserverRef.current = new ResizeObserver(update);
		}
		const observer = containerObserverRef.current;
		observer.observe(el);
		return () => observer.unobserve(el);
	}, []);

	// ponytail: `canvasSize` used to be a SEPARATE DOM measurement of `frameRef` (its own
	// ResizeObserver, watching the frame element after it's sized). That was a second source
	// of truth for the exact same number `frameSize` below already computes synchronously from
	// `containerSize` + the aspect ratio -- and being observer-driven, it could go stale
	// relative to `frameSize` (this file's own comment above documents a known Chromium
	// ResizeObserver double-observe/freeze failure mode; a remount of the frame element would
	// leave this second observer watching a detached node forever). That staleness meant the
	// webcam-position math below (which needs to agree with the frame's ACTUAL rendered size)
	// could clamp against a WRONG canvas size after switching aspect ratio -- manifesting as
	// "can't drag the webcam flush to the edge" at non-default ratios. `frameSize` is already
	// exactly what the frame is styled to (`width: frameSize.width` a few lines below), so it's
	// used directly everywhere `canvasSize` used to be — one source of truth, no separate
	// observer that can desync from it.
	// `resolveAspectRatioValue`, not bare `getAspectRatioValue`: the latter has no document to
	// resolve the legacy "native" selection against and answers 16/9 for it, so a project saved
	// with "native" over portrait footage framed the preview 16:9 while `pickOutputDims` handed
	// the compositor a portrait `output` — preview and export disagreed on the frame's shape.
	const frameSize = useMemo(() => {
		const ratio = resolveAspectRatioValue(document, settings.aspectRatio);
		const { width: containerWidth, height: containerHeight } = containerSize;
		if (containerWidth <= 0 || containerHeight <= 0)
			return { width: containerWidth, height: containerHeight };
		if (containerWidth / containerHeight > ratio) {
			const height = containerHeight;
			return { width: Math.round(height * ratio), height: Math.round(height) };
		}
		const width = containerWidth;
		return { width: Math.round(width), height: Math.round(width / ratio) };
	}, [containerSize, settings.aspectRatio, document]);

	// Crop is per-clip (see clipSchema.cropRegion) — resolve it from whichever
	// clip the playhead is currently inside, the same lookup VirtualPreview
	// itself uses to map playback position back to a clip. `undefined` (no
	// crop stored) normalises to the identity region.
	const activeClip = useMemo(
		() => (activeClipId ? (clipById.get(activeClipId) ?? null) : null),
		[activeClipId, clipById],
	);
	const cropRegion: CropRegion = activeClip?.cropRegion ?? DEFAULT_CROP_REGION;

	// P4 — the layout preset is global (one panel for the whole timeline) but the camera
	// is per clip, so the layout has to be resolved against the clip under the playhead.
	const activeCameraTrack: AxcutCameraTrack | null = activeClip
		? (assetById.get(activeClip.assetId)?.cameraTrack ?? null)
		: null;
	const activeSourceTimeSec = activeClip
		? activeClip.sourceStartSec +
			Math.max(
				0,
				Math.min(
					(activeClip.sourceEndSec ?? activeClip.sourceStartSec) - activeClip.sourceStartSec,
					structuralTimeSec - activeClip.timelineStartSec,
				),
			)
		: null;
	const activeClipHasCamera = Boolean(activeCameraTrack?.visible && activeCameraTrack.sourcePath);

	const layout = useMemo(() => {
		// A clip with no camera lays out as "no-webcam", whatever the panel says. Hiding
		// only the webcam slot is not enough: the block presets size the SCREEN off the
		// block, so the screen stayed squeezed into its half with nothing beside it.
		const preset = (
			activeClipHasCamera ? settings.webcamLayoutPreset : "no-webcam"
		) as WebcamLayoutPreset;
		const mask = settings.webcamMaskShape as WebcamMaskShape;
		// ponytail: padding shrinks the available content area for ALL layouts
		// (PiP/dual/stack) so the screen doesn't fill the canvas edge-to-edge.
		// In vertical-stack this caps the camera strip height: at padding=0 the
		// camera reaches 40% of canvas; at padding=50 it falls to ~32%;
		// at padding=100 the screen takes even more.
		const paddingFit = clamp(1 - (clamp(settings.padding, 0, 100) / 100) * 0.4, 0.4, 1);
		const maxContentSize = {
			width: Math.round(frameSize.width * paddingFit),
			height: Math.round(frameSize.height * paddingFit),
		};
		// The screen box must be fit to the CROPPED aspect ratio, not the full
		// source frame's — otherwise VirtualPreview's crop math (which assumes
		// its container is already correctly proportioned for the crop) would
		// stretch the video to fill a mis-shaped box.
		const fullScreenSize = screenNativeSize ?? SCREEN_SOURCE_SIZE;
		const croppedScreenSize = {
			width: Math.max(1, Math.round(fullScreenSize.width * cropRegion.width)),
			height: Math.max(1, Math.round(fullScreenSize.height * cropRegion.height)),
		};
		return computeCompositeLayout({
			canvasSize: frameSize,
			maxContentSize,
			screenSize: croppedScreenSize,
			webcamSize: preset === "no-webcam" ? null : WEBCAM_SOURCE_SIZE,
			layoutPreset: preset,
			webcamSizePreset: settings.webcamSizePreset,
			// ponytail: PiP webcam is grabbable. Pass through the user's
			// position so the layout math places it at the dragged spot, not
			// the legacy default. Dual-frame / vertical-stack / no-webcam ignore
			// it (their preset definitions hardcode their own placement).
			webcamPosition: preset === "picture-in-picture" ? settings.webcamPosition : null,
			webcamMaskShape: mask,
		});
	}, [
		frameSize,
		screenNativeSize,
		cropRegion,
		activeClipHasCamera,
		settings.webcamLayoutPreset,
		settings.webcamMaskShape,
		settings.webcamSizePreset,
		settings.webcamPosition,
		settings.padding,
	]);

	// Full Camera: during a cameraFullscreen region the webcam takes the whole
	// frame and eases back. Same `computeCameraFullscreenRect` call as both
	// exporters and the native compositor, so all four animate identically.
	const preparedCameraFullscreenRegions = useMemo(
		() => prepareCameraFullscreenRegions(props.cameraFullscreenRegions ?? []),
		[props.cameraFullscreenRegions],
	);
	const preparedSpeedRegions = useMemo(
		() => prepareSpeedRegions(props.speedRegions ?? []),
		[props.speedRegions],
	);
	const tilt3DRegions = props.tilt3DRegions ?? [];
	const cameraFullscreenProgress = useMemo(
		() =>
			computePreparedCameraFullscreenProgress(
				preparedCameraFullscreenRegions,
				Math.round(structuralTimeSec * 1000),
			),
		[preparedCameraFullscreenRegions, structuralTimeSec],
	);
	const effectiveLayout = useMemo<WebcamCompositeLayout | null>(() => {
		if (!layout?.webcamRect || cameraFullscreenProgress <= 0) return layout;
		return {
			...layout,
			webcamRect: computeCameraFullscreenRect(
				layout.webcamRect,
				frameSize,
				cameraFullscreenProgress,
			),
		};
	}, [layout, cameraFullscreenProgress, frameSize]);

	const frameStyle = useMemo(() => buildFrameStyle(settings), [settings]);
	const screenStyle = useMemo(
		() => buildScreenStyle(layout, settings, frameSize, previewPolicy.visualQuality),
		[layout, settings, frameSize, previewPolicy.visualQuality],
	);
	const displayedWebcamLayout = previewPolicy.useNativeCompositor ? effectiveLayout : layout;
	const webcamStyle = useMemo(
		() => buildWebcamStyle(displayedWebcamLayout, settings, frameSize, previewPolicy.visualQuality),
		[displayedWebcamLayout, settings, frameSize, previewPolicy.visualQuality],
	);

	// Animate 3D Tilt directly from the visual clock on the outer screen stage,
	// so it composes smoothly with VirtualPreview's inner zoom & cursor follow.
	useEffect(() => {
		const stage = screenStageRef.current;
		const screenRect = layout?.screenRect;
		if (!stage || !screenRect || screenRect.width <= 0 || screenRect.height <= 0) {
			return;
		}
		let previousTransform = stage.style.transform;
		const paint = () => {
			if (tilt3DRegions.length === 0) {
				if (previousTransform !== "" || stage.style.transform !== "") {
					previousTransform = "";
					stage.style.transform = "";
				}
				return;
			}
			const timeMs = clockRef.current.virtualTimeSec * 1000;
			const activeSpeed = findActivePreparedSpeedRegion(preparedSpeedRegions, Math.round(timeMs));
			const evaluation = evaluateTilt3DAt(
				tilt3DRegions,
				timeMs,
				activeSpeed?.speed ?? 1,
				settings.screenAnimationStyle,
			);
			const nextTransform = evaluation.active
				? buildTilt3DCssTransform(
						evaluation.rotation,
						screenRect.width,
						screenRect.height,
						evaluation.scale,
						evaluation.translateX,
						evaluation.translateY,
					)
				: "";
			if (nextTransform === previousTransform && stage.style.transform === nextTransform) return;
			previousTransform = nextTransform;
			stage.style.transform = nextTransform;
		};
		paint();
		return clockRef.subscribe(paint);
	}, [
		clockRef,
		layout?.screenRect,
		preparedSpeedRegions,
		settings.screenAnimationStyle,
		tilt3DRegions,
	]);

	// Animate Full Camera directly from the visual clock in every mode.
	// Keeping this out of React prevents the 60/30 Hz project-store budget from
	// stepping the camera rect and avoids re-rendering the full preview subtree.
	useEffect(() => {
		if (!layout?.webcamRect || frameSize.width <= 0 || frameSize.height <= 0) {
			return;
		}
		const slot = webcamSlotRef.current;
		if (!slot) return;
		const baseRect = layout.webcamRect;
		let previousProgress = Number.NaN;
		let previousGeometry = "";
		const paint = () => {
			const progress = computePreparedCameraFullscreenProgress(
				preparedCameraFullscreenRegions,
				Math.round(clockRef.current.virtualTimeSec * 1000),
			);
			if (progress === previousProgress) return;
			previousProgress = progress;
			const rect =
				progress > 0 ? computeCameraFullscreenRect(baseRect, frameSize, progress) : baseRect;
			const clipPath =
				getCssClipPath(rect.maskShape ?? (settings.webcamMaskShape as WebcamMaskShape)) ?? "";
			const left = `${(rect.x / frameSize.width) * 100}%`;
			const top = `${(rect.y / frameSize.height) * 100}%`;
			const width = `${(rect.width / frameSize.width) * 100}%`;
			const height = `${(rect.height / frameSize.height) * 100}%`;
			const borderRadius = `${rect.borderRadius}px`;
			const geometry = `${left}|${top}|${width}|${height}|${borderRadius}|${clipPath}`;
			if (geometry === previousGeometry) return;
			previousGeometry = geometry;
			slot.style.left = left;
			slot.style.top = top;
			slot.style.width = width;
			slot.style.height = height;
			slot.style.borderRadius = borderRadius;
			slot.style.clipPath = clipPath;
			const video = slot.querySelector("video");
			if (video) {
				video.style.borderRadius = borderRadius;
				video.style.clipPath = clipPath;
			}
		};
		paint();
		return clockRef.subscribe(paint);
	}, [clockRef, frameSize, layout, preparedCameraFullscreenRegions, settings.webcamMaskShape]);
	// `layout` already resolves to "no-webcam" (hence `webcamRect: null`) for a
	// camera-less clip, so this is belt-and-braces rather than the only guard.
	const showWebcamSlot = Boolean(layout?.webcamRect && activeClipHasCamera);
	const [isPlaying, setIsPlaying] = useState(false);
	const [screenVideoEl, setScreenVideoEl] = useState<HTMLVideoElement | null>(null);
	const mainAsset =
		activeClip && (settings.recordingMode === "camera-only" || !activeClipHasCamera)
			? assetById.get(activeClip.assetId)
			: null;
	const mainPortraitSource = mainAsset ? portraitSource(mainAsset, true) : null;
	const mainPortrait = usePortraitPreview(
		screenVideoEl,
		mainPortraitSource?.mattePath ?? null,
		mainPortraitSource?.sourcePath ?? null,
	);
	const handleVideoElement = props.onVideoElement;
	// Relay the visible screen video so the transport can own play/pause without adding a decoder.
	const relayIsPlaying = useCallback(
		(el: HTMLVideoElement | null) => {
			setScreenVideoEl(el);
			handleVideoElement(el);
			setIsPlaying(!el?.paused);
		},
		[handleVideoElement],
	);
	const relayLoadedMetadata = useCallback(
		(durationSec: number, assetId: string, videoWidth: number, videoHeight: number) => {
			if (videoWidth > 0 && videoHeight > 0) {
				setScreenNativeSize((prev) =>
					prev?.width === videoWidth && prev?.height === videoHeight
						? prev
						: { width: videoWidth, height: videoHeight },
				);
			}
			props.onLoadedMetadata(durationSec, assetId);
		},
		[props.onLoadedMetadata],
	);
	const relayProps = {
		...props,
		onVideoElement: relayIsPlaying,
		onLoadedMetadata: relayLoadedMetadata,
		cropRegion,
		clockRef,
	};

	const handleWebcamPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (settings.webcamLayoutPreset !== "picture-in-picture") return;
		if (isPlaying) return;
		const slot = webcamSlotRef.current;
		if (!slot) return;
		const slotRect = slot.getBoundingClientRect();
		const frameRect = frameRef.current?.getBoundingClientRect();
		if (!frameRect) return;
		event.preventDefault();
		event.stopPropagation();
		const offsetX = event.clientX - (slotRect.left + slotRect.width / 2);
		const offsetY = event.clientY - (slotRect.top + slotRect.height / 2);
		slot.setPointerCapture(event.pointerId);

		const handleMove = (e: PointerEvent) => {
			const frameNow = frameRef.current?.getBoundingClientRect();
			if (!frameNow) return;
			const cx = clamp01((e.clientX - offsetX - frameNow.left) / frameNow.width);
			const cy = clamp01((e.clientY - offsetY - frameNow.top) / frameNow.height);
			setLive({ webcamPosition: { cx, cy } });
		};
		const handleUp = () => {
			slot.removeEventListener("pointermove", handleMove);
			slot.removeEventListener("pointerup", handleUp);
			slot.removeEventListener("pointercancel", handleUp);
			try {
				slot.releasePointerCapture(event.pointerId);
			} catch {
				// pointer already released
			}
			void commit();
		};
		slot.addEventListener("pointermove", handleMove);
		slot.addEventListener("pointerup", handleUp);
		slot.addEventListener("pointercancel", handleUp);
	};

	const isPipGrab = settings.webcamLayoutPreset === "picture-in-picture";

	const selectedZoomRegion = props.selectedZoomRegionId
		? (props.zoomRegions?.find((z) => z.id === props.selectedZoomRegionId) ?? null)
		: null;
	// The gimbal is offered whenever the zoom resolves to manual focus. In a camera-only take
	// there is no cursor to follow, so a region stored as "auto" is manual in effect and its
	// focus point must stay draggable — the overlay itself bows out on `focusMode === "auto"`.
	const selectedZoomGimbal = selectedZoomRegion
		? {
				...selectedZoomRegion,
				focusMode: effectiveZoomFocusMode(selectedZoomRegion, {
					cameraOnly: settings.recordingMode === "camera-only",
					autoFocusAll: settings.autoFocusAll,
				}),
			}
		: null;

	return (
		<div
			ref={frameRef}
			className={styles.previewFrame}
			data-preview-renderer={previewPolicy.useNativeCompositor ? "native" : "renderer"}
			style={{ ...frameStyle, width: frameSize.width, height: frameSize.height }}
		>
			{/* Interactive modes use the already-present browser videos as their sole pixel source.
			    This branch remains as an implementation fallback while the native compositor API is
			    retained for export/parity work, but ordinary policies deliberately never mount it:
			    doing so would add native decode, full-frame RGBA readback and Electron IPC. */}
			{previewPolicy.useNativeCompositor ? <NativeCompositorOverlay /> : null}
			{layout?.screenRect ? (
				<div
					ref={screenStageRef}
					className={styles.screenStage}
					style={{ ...screenStyle, transformStyle: "preserve-3d", willChange: "transform" }}
				>
					{(() => {
						// ponytail: PreviewCompositor (Pixi v8) regressed the screen
						// preview — the `<video>` is `visibility: hidden` while it's
						// the decode source for a Pixi VideoSource, and the
						// combination of `setPixiReady` + `canvasSize === {0,0}` on
						// mount produces a 1x1 canvas that the resize effect never
						// widens (the user reports either an empty stage showing
						// the wallpaper through, or a black rectangle where the
						// screen recording should be). Falling back to the legacy
						// VirtualPreview path — CSS-transformed <video> + measure
						// on ResizeObserver — until the Pixi path is hardened
						// behind a flag with its own tests.
						// See technical-documentation/architecture/preview.md
						// (todo) for the failure write-up.
						void relayProps.clockRef;
						const zoomBoundMosaics =
							props.mosaicRegions?.filter((r) => r.followZoom !== false) ?? [];
						const mosaicOverlayInZoom =
							zoomBoundMosaics.length > 0 &&
							props.onSelectMosaic &&
							props.onMosaicRectChange &&
							props.onMosaicCommit ? (
								<MosaicOverlay
									regions={zoomBoundMosaics}
									selectedMosaicId={props.selectedMosaicId ?? null}
									containerWidth={layout.screenRect.width}
									containerHeight={layout.screenRect.height}
									clockRef={clockRef}
									videoElement={screenVideoEl}
									onSelectMosaic={props.onSelectMosaic}
									onRectChange={props.onMosaicRectChange}
									onCommit={props.onMosaicCommit}
								/>
							) : null;
						return (
							<VirtualPreview
								{...relayProps}
								mainPortrait={mainPortrait}
								videoStyle={videoBorderRadiusStyle(layout, settings)}
								videoFrameOverlay={mosaicOverlayInZoom}
							/>
						);
					})()}
					{selectedZoomGimbal?.focusMode === "manual" && props.onZoomFocusChange ? (
						<ZoomFocusOverlay
							region={selectedZoomGimbal}
							isPlaying={isPlaying}
							onFocusChange={props.onZoomFocusChange}
							onFocusCommit={props.onZoomFocusCommit}
						/>
					) : null}
					{props.annotationRegions &&
					props.onSelectAnnotation &&
					props.onAnnotationPositionChange &&
					props.onAnnotationRectChange &&
					props.onAnnotationCommit ? (
						<AnnotationLayer
							annotations={props.annotationRegions}
							selectedAnnotationId={props.selectedAnnotationId ?? null}
							currentTimeSec={structuralTimeSec}
							containerWidth={layout.screenRect.width}
							containerHeight={layout.screenRect.height}
							onSelectAnnotation={props.onSelectAnnotation}
							onPositionChange={props.onAnnotationPositionChange}
							onRectChange={props.onAnnotationRectChange}
							onCommit={props.onAnnotationCommit}
							renderContent={!previewPolicy.useNativeCompositor}
							clockRef={clockRef}
						/>
					) : null}
					{(() => {
						const viewportMosaics =
							props.mosaicRegions?.filter((r) => r.followZoom === false) ?? [];
						return viewportMosaics.length > 0 &&
							props.onSelectMosaic &&
							props.onMosaicRectChange &&
							props.onMosaicCommit ? (
							<MosaicOverlay
								regions={viewportMosaics}
								selectedMosaicId={props.selectedMosaicId ?? null}
								containerWidth={layout.screenRect.width}
								containerHeight={layout.screenRect.height}
								clockRef={clockRef}
								videoElement={screenVideoEl}
								onSelectMosaic={props.onSelectMosaic}
								onRectChange={props.onMosaicRectChange}
								onCommit={props.onMosaicCommit}
							/>
						) : null;
					})()}
					{!previewPolicy.useNativeCompositor ? (
						<CaptionsOverlay clockRef={clockRef} containerHeight={layout.screenRect.height} />
					) : null}
				</div>
			) : null}
			{layout?.webcamRect && showWebcamSlot ? (
				<div
					ref={webcamSlotRef}
					className={styles.webcamSlot}
					style={{
						...webcamStyle,
						cursor: isPipGrab && !isPlaying ? "grab" : "default",
						touchAction: "none",
					}}
					onPointerDown={isPipGrab ? handleWebcamPointerDown : undefined}
					aria-label={te("preview.webcamPreview")}
				>
					<WebcamOverlay
						clips={props.clips}
						resolvedCameraTrack={activeCameraTrack}
						resolvedSourceTimeSec={activeSourceTimeSec}
						currentTimeSec={structuralTimeSec}
						onTimeChange={props.onTimeChange}
						isPlaying={isPlaying}
						clockRef={clockRef}
						borderRadius={
							displayedWebcamLayout?.webcamRect?.borderRadius ?? layout.webcamRect.borderRadius
						}
						webcamMaskShape={
							displayedWebcamLayout?.webcamRect?.maskShape ?? settings.webcamMaskShape
						}
						layoutPreset={settings.webcamLayoutPreset}
						playbackEnabled={!previewPolicy.useNativeCompositor}
					/>
				</div>
			) : null}
		</div>
	);
}

// ponytail: resolve `settings.wallpaper` to an actual CSS background. Image
// wallpapers must go through resolveImageWallpaperUrl (→ getAssetPath): in the
// packaged Electron app the renderer loads over file://, where a bare
// `/wallpapers/foo.jpg` points at the filesystem root and 404s, so the custom
// background silently failed to paint (worked in the http dev server only).
// classifyWallpaper also handles color-function (rgb/hsl/…) and every gradient
// variant, which the old ad-hoc startsWith checks missed.
function resolveWallpaperImageUrl(imagePath: string): string | null {
	try {
		return resolveImageWallpaperUrl(imagePath);
	} catch {
		return null;
	}
}

// Canvas: wallpaper only — no padding, no shadow.
function buildFrameStyle(settings: EditorSettingsSnapshot): React.CSSProperties {
	const w = classifyWallpaper(settings.wallpaper);
	if (w.kind === "color") return { backgroundColor: w.value };
	if (w.kind === "gradient") return { backgroundImage: w.value, backgroundSize: "cover" };
	const url = resolveWallpaperImageUrl(w.path);
	if (!url) return {};
	return {
		backgroundImage: `url(${url})`,
		backgroundSize: "cover",
		backgroundPosition: "center",
		backgroundRepeat: "no-repeat",
	};
}

// Screen stage: rectangle from the composite layout, converted to percentages
// of the frame. It hosts the visible browser video and interactive overlays.
function buildScreenStyle(
	layout: WebcamCompositeLayout | null,
	settings: EditorSettingsSnapshot,
	canvasSize: { width: number; height: number },
	visualQuality: "full" | "reduced",
): React.CSSProperties {
	if (!layout?.screenRect) return { display: "none" };
	const r = layout.screenRect;
	return {
		position: "absolute",
		left: `${(r.x / canvasSize.width) * 100}%`,
		top: `${(r.y / canvasSize.height) * 100}%`,
		width: `${(r.width / canvasSize.width) * 100}%`,
		height: `${(r.height / canvasSize.height) * 100}%`,
		overflow: "hidden",
		display: "flex",
		boxShadow:
			visualQuality === "reduced" || settings.shadowIntensity <= 0
				? "none"
				: `0 ${Math.max(4, 18 * settings.shadowIntensity)}px ${Math.max(10, 42 * settings.shadowIntensity)}px rgba(0, 0, 0, ${Math.min(0.72, settings.shadowIntensity)})`,
	};
}

function videoBorderRadiusStyle(
	layout: WebcamCompositeLayout | null,
	settings: EditorSettingsSnapshot,
): React.CSSProperties {
	const borderRadius = layout?.screenBorderRadius ?? settings.borderRadius;
	return { borderRadius: `${borderRadius}px` };
}

// Webcam slot: full composite-layout rect — sizes/positions both the visible
// webcam video and its drag hitbox. `clipPath` also shapes the pointer-event
// area (for example the circle mask).
function buildWebcamStyle(
	layout: WebcamCompositeLayout | null,
	settings: EditorSettingsSnapshot,
	canvasSize: { width: number; height: number },
	visualQuality: "full" | "reduced",
): React.CSSProperties {
	if (!layout?.webcamRect) return { display: "none" };
	const r = layout.webcamRect;
	// The RECT's own shape, not the setting: Full Camera flattens the mask to a
	// rectangle as it takes the frame, and the hitbox must follow (a circular
	// clip-path over a full-screen camera would swallow clicks everywhere but a
	// disc in the middle).
	const mask = r.maskShape ?? (settings.webcamMaskShape as WebcamMaskShape);
	const clipPath = getCssClipPath(mask);
	const base: React.CSSProperties = {
		position: "absolute",
		left: `${(r.x / canvasSize.width) * 100}%`,
		top: `${(r.y / canvasSize.height) * 100}%`,
		width: `${(r.width / canvasSize.width) * 100}%`,
		height: `${(r.height / canvasSize.height) * 100}%`,
		borderRadius: `${r.borderRadius}px`,
		overflow: "hidden",
		display: "flex",
		background: "transparent",
		boxShadow:
			visualQuality === "reduced" || settings.shadowIntensity <= 0
				? "none"
				: `0 ${Math.max(3, 12 * settings.shadowIntensity)}px ${Math.max(8, 28 * settings.shadowIntensity)}px rgba(0, 0, 0, ${Math.min(0.65, settings.shadowIntensity)})`,
	};
	return clipPath ? { ...base, clipPath } : base;
}
