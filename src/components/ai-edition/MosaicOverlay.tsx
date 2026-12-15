import { useEffect, useRef, useState } from "react";
import { Rnd } from "react-rnd";
import {
	isMosaicActiveAt,
	MOSAIC_MIN_SIZE_PCT,
	type MosaicRegion,
} from "@/lib/ai-edition/timeline/mosaic";
import type { PlaybackClockRef } from "@/lib/ai-edition/timeline/playback-clock";

interface MosaicOverlayProps {
	regions: MosaicRegion[];
	selectedMosaicId: string | null;
	containerWidth: number;
	containerHeight: number;
	clockRef: PlaybackClockRef;
	videoElement: HTMLVideoElement | null;
	onSelectMosaic: (id: string) => void;
	onRectChange: (
		id: string,
		patch: { x: number; y: number; width: number; height: number },
	) => void;
	onCommit: () => void;
}

interface MosaicBoxPx {
	x: number;
	y: number;
	width: number;
	height: number;
}

function shapeBorderRadius(region: MosaicRegion): string {
	if (region.shape === "ellipse") return "50%";
	if (region.shape === "rounded") return `${region.borderRadius}px`;
	return "0px";
}

function paintPixelateCanvas(
	canvas: HTMLCanvasElement,
	offscreen: HTMLCanvasElement,
	video: HTMLVideoElement,
	box: MosaicBoxPx,
	containerWidth: number,
	containerHeight: number,
	blockSize: number,
) {
	if (
		video.readyState < 2 ||
		video.videoWidth <= 0 ||
		video.videoHeight <= 0 ||
		containerWidth <= 0 ||
		containerHeight <= 0 ||
		box.width <= 1 ||
		box.height <= 1
	) {
		return;
	}

	const cw = Math.max(1, Math.round(box.width));
	const ch = Math.max(1, Math.round(box.height));
	if (canvas.width !== cw) canvas.width = cw;
	if (canvas.height !== ch) canvas.height = ch;

	// Account for object-fit: contain letterboxing inside the screen container.
	const videoAspect = video.videoWidth / video.videoHeight;
	const containerAspect = containerWidth / containerHeight;
	let drawW = containerWidth;
	let drawH = containerHeight;
	let drawX = 0;
	let drawY = 0;
	if (videoAspect > containerAspect) {
		drawH = containerWidth / videoAspect;
		drawY = (containerHeight - drawH) / 2;
	} else {
		drawW = containerHeight * videoAspect;
		drawX = (containerWidth - drawW) / 2;
	}

	const sx = ((box.x - drawX) / drawW) * video.videoWidth;
	const sy = ((box.y - drawY) / drawH) * video.videoHeight;
	const sw = (box.width / drawW) * video.videoWidth;
	const sh = (box.height / drawH) * video.videoHeight;

	const safeBlock = Math.max(4, Math.round(blockSize));
	const cols = Math.max(1, Math.round(cw / safeBlock));
	const rows = Math.max(1, Math.round(ch / safeBlock));
	if (offscreen.width !== cols) offscreen.width = cols;
	if (offscreen.height !== rows) offscreen.height = rows;

	const offCtx = offscreen.getContext("2d");
	const ctx = canvas.getContext("2d");
	if (!offCtx || !ctx) return;

	offCtx.imageSmoothingEnabled = true;
	offCtx.clearRect(0, 0, cols, rows);
	offCtx.drawImage(video, sx, sy, sw, sh, 0, 0, cols, rows);

	ctx.imageSmoothingEnabled = false;
	ctx.clearRect(0, 0, cw, ch);
	ctx.drawImage(offscreen, 0, 0, cols, rows, 0, 0, cw, ch);
}

interface MosaicItemProps {
	region: MosaicRegion;
	isSelected: boolean;
	containerWidth: number;
	containerHeight: number;
	clockRef: PlaybackClockRef;
	videoElement: HTMLVideoElement | null;
	onSelect: (id: string) => void;
	onRectChange: (
		id: string,
		patch: { x: number; y: number; width: number; height: number },
	) => void;
	onCommit: () => void;
}

function MosaicItem({
	region,
	isSelected,
	containerWidth,
	containerHeight,
	clockRef,
	videoElement,
	onSelect,
	onRectChange,
	onCommit,
}: MosaicItemProps) {
	const wrapperRef = useRef<HTMLDivElement | null>(null);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const offscreenRef = useRef<HTMLCanvasElement | null>(null);
	const interactingRef = useRef(false);
	const [dragScale, setDragScale] = useState(1);

	const [liveBox, setLiveBox] = useState<MosaicBoxPx>(() => ({
		x: (region.x / 100) * containerWidth,
		y: (region.y / 100) * containerHeight,
		width: Math.max(
			(MOSAIC_MIN_SIZE_PCT / 100) * containerWidth,
			(region.width / 100) * containerWidth,
		),
		height: Math.max(
			(MOSAIC_MIN_SIZE_PCT / 100) * containerHeight,
			(region.height / 100) * containerHeight,
		),
	}));
	const liveBoxRef = useRef<MosaicBoxPx>(liveBox);
	liveBoxRef.current = liveBox;

	useEffect(() => {
		if (!interactingRef.current) {
			const next: MosaicBoxPx = {
				x: (region.x / 100) * containerWidth,
				y: (region.y / 100) * containerHeight,
				width: Math.max(
					(MOSAIC_MIN_SIZE_PCT / 100) * containerWidth,
					(region.width / 100) * containerWidth,
				),
				height: Math.max(
					(MOSAIC_MIN_SIZE_PCT / 100) * containerHeight,
					(region.height / 100) * containerHeight,
				),
			};
			liveBoxRef.current = next;
			setLiveBox(next);
		}
	}, [region.x, region.y, region.width, region.height, containerWidth, containerHeight]);

	const repaintPixelate = useRef<() => void>(() => undefined);
	repaintPixelate.current = () => {
		if (region.style !== "pixelate" || !videoElement || !canvasRef.current) return;
		if (!offscreenRef.current) {
			offscreenRef.current = document.createElement("canvas");
		}
		paintPixelateCanvas(
			canvasRef.current,
			offscreenRef.current,
			videoElement,
			liveBoxRef.current,
			containerWidth,
			containerHeight,
			region.intensity,
		);
	};

	// Subscribe directly to PlaybackClockRef for 0-overhead visibility + pixelate updates.
	useEffect(() => {
		const wrapper = wrapperRef.current;
		if (!wrapper) return;
		let prevVisible: boolean | null = null;

		const sync = () => {
			const active = isMosaicActiveAt(
				{ startMs: region.startMs, endMs: region.endMs },
				clockRef.current.virtualTimeSec * 1000,
			);
			if (active !== prevVisible) {
				prevVisible = active;
				wrapper.style.visibility = active ? "visible" : "hidden";
				wrapper.style.pointerEvents = active ? "auto" : "none";
			}
			if (active && region.style === "pixelate") {
				repaintPixelate.current();
			}
		};

		sync();
		return clockRef.subscribe(sync);
	}, [clockRef, region.startMs, region.endMs, region.style]);

	// Repaint immediately when box, style, or intensity changes while paused.
	useEffect(() => {
		if (region.style === "pixelate" && videoElement && canvasRef.current) {
			if (!offscreenRef.current) {
				offscreenRef.current = document.createElement("canvas");
			}
			paintPixelateCanvas(
				canvasRef.current,
				offscreenRef.current,
				videoElement,
				liveBox,
				containerWidth,
				containerHeight,
				region.intensity,
			);
		}
	}, [region.style, region.intensity, liveBox, videoElement, containerWidth, containerHeight]);

	const commitBox = (box: MosaicBoxPx) => {
		if (containerWidth <= 0 || containerHeight <= 0) return;
		const width = Math.max(MOSAIC_MIN_SIZE_PCT, Math.min(100, (box.width / containerWidth) * 100));
		const height = Math.max(
			MOSAIC_MIN_SIZE_PCT,
			Math.min(100, (box.height / containerHeight) * 100),
		);
		const x = Math.max(0, Math.min(100 - width, (box.x / containerWidth) * 100));
		const y = Math.max(0, Math.min(100 - height, (box.y / containerHeight) * 100));
		onRectChange(region.id, { x, y, width, height });
		onCommit();
	};

	const radius = shapeBorderRadius(region);
	const minW = Math.max(16, (MOSAIC_MIN_SIZE_PCT / 100) * containerWidth);
	const minH = Math.max(16, (MOSAIC_MIN_SIZE_PCT / 100) * containerHeight);
	const measureCurrentScale = () => {
		const wrapper = wrapperRef.current;
		if (!wrapper || containerWidth <= 0) return 1;
		const rect = wrapper.getBoundingClientRect();
		const s = rect.width / containerWidth;
		return Number.isFinite(s) && s > 0.1 ? s : 1;
	};

	return (
		<div
			ref={wrapperRef}
			style={{
				position: "absolute",
				inset: 0,
				pointerEvents: "none",
				visibility: "hidden",
				zIndex: isSelected ? 22 : 18,
			}}
		>
			<Rnd
				bounds="parent"
				scale={dragScale}
				size={{ width: liveBox.width, height: liveBox.height }}
				position={{ x: liveBox.x, y: liveBox.y }}
				minWidth={minW}
				minHeight={minH}
				style={{
					pointerEvents: "auto",
					cursor: "move",
				}}
				onMouseDown={(e) => {
					e.stopPropagation();
					setDragScale(measureCurrentScale());
					onSelect(region.id);
				}}
				onDragStart={() => {
					interactingRef.current = true;
					setDragScale(measureCurrentScale());
					onSelect(region.id);
				}}
				onDrag={(_e, d) => {
					const next = { ...liveBoxRef.current, x: d.x, y: d.y };
					liveBoxRef.current = next;
					setLiveBox(next);
				}}
				onDragStop={(_e, d) => {
					interactingRef.current = false;
					const next = { ...liveBoxRef.current, x: d.x, y: d.y };
					liveBoxRef.current = next;
					setLiveBox(next);
					commitBox(next);
				}}
				onResizeStart={() => {
					interactingRef.current = true;
					setDragScale(measureCurrentScale());
					onSelect(region.id);
				}}
				onResize={(_e, _dir, ref, _delta, position) => {
					const next: MosaicBoxPx = {
						x: position.x,
						y: position.y,
						width: ref.offsetWidth,
						height: ref.offsetHeight,
					};
					liveBoxRef.current = next;
					setLiveBox(next);
				}}
				onResizeStop={(_e, _dir, ref, _delta, position) => {
					interactingRef.current = false;
					const next: MosaicBoxPx = {
						x: position.x,
						y: position.y,
						width: ref.offsetWidth,
						height: ref.offsetHeight,
					};
					liveBoxRef.current = next;
					setLiveBox(next);
					commitBox(next);
				}}
				resizeHandleStyles={
					isSelected
						? {
								topLeft: {
									width: 10,
									height: 10,
									left: -5,
									top: -5,
									borderRadius: "50%",
									background: "#7366FF",
									border: "2px solid #0b1015",
								},
								topRight: {
									width: 10,
									height: 10,
									right: -5,
									top: -5,
									borderRadius: "50%",
									background: "#7366FF",
									border: "2px solid #0b1015",
								},
								bottomLeft: {
									width: 10,
									height: 10,
									left: -5,
									bottom: -5,
									borderRadius: "50%",
									background: "#7366FF",
									border: "2px solid #0b1015",
								},
								bottomRight: {
									width: 10,
									height: 10,
									right: -5,
									bottom: -5,
									borderRadius: "50%",
									background: "#7366FF",
									border: "2px solid #0b1015",
								},
							}
						: undefined
				}
			>
				<div
					data-testid={`mosaic-overlay-${region.id}`}
					style={{
						position: "relative",
						width: "100%",
						height: "100%",
						borderRadius: radius,
						overflow: "hidden",
						boxSizing: "border-box",
						outline: "none",
						border: "none",
						...(region.style === "blur"
							? {
									backdropFilter: `blur(${region.intensity}px)`,
									WebkitBackdropFilter: `blur(${region.intensity}px)`,
									background: "rgba(255, 255, 255, 0.06)",
								}
							: region.style === "solid"
								? {
										background: region.color,
									}
								: {}),
					}}
				>
					{region.style === "pixelate" ? (
						<canvas
							ref={canvasRef}
							style={{
								display: "block",
								width: "100%",
								height: "100%",
								imageRendering: "pixelated",
								pointerEvents: "none",
							}}
						/>
					) : null}
				</div>
			</Rnd>
		</div>
	);
}

export function MosaicOverlay({
	regions,
	selectedMosaicId,
	containerWidth,
	containerHeight,
	clockRef,
	videoElement,
	onSelectMosaic,
	onRectChange,
	onCommit,
}: MosaicOverlayProps) {
	if (regions.length === 0 || containerWidth <= 0 || containerHeight <= 0) {
		return null;
	}
	return (
		<>
			{regions.map((region) => (
				<MosaicItem
					key={region.id}
					region={region}
					isSelected={region.id === selectedMosaicId}
					containerWidth={containerWidth}
					containerHeight={containerHeight}
					clockRef={clockRef}
					videoElement={videoElement}
					onSelect={onSelectMosaic}
					onRectChange={onRectChange}
					onCommit={onCommit}
				/>
			))}
		</>
	);
}
