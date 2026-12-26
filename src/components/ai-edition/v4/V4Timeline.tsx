import {
	Box,
	Captions,
	Clock,
	Crosshair,
	Grid3x3,
	Layers,
	Loader2,
	Magnet,
	Maximize2,
	MessageSquare,
	Pencil,
	Plus,
	Scissors,
	SlidersHorizontal,
	Sparkles,
	Trash2,
	Wand2,
	X,
	ZoomIn,
} from "lucide-react";
import {
	memo,
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { fromFileUrl } from "@/components/video-editor/projectPersistence";
import { ZOOM_DEPTH_SCALES } from "@/components/video-editor/types";
import { useScopedT } from "@/contexts/I18nContext";
import { useAudioPeaks } from "@/hooks/useAudioPeaks";
import { createId } from "@/lib/ai-edition/document/ids";
import { setUiProbeScrubbing } from "@/lib/ai-edition/perf/uiFrameProbe";
import type { AxcutClip } from "@/lib/ai-edition/schema";
import { getEditorSettings, patchEditorSettings } from "@/lib/ai-edition/store/editorSettings";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import {
	useAssetTranscriptions,
	useTimelineTranscriptGate,
	useTranscriptionStore,
} from "@/lib/ai-edition/store/transcriptionStore";
import { useChatPromptBus } from "@/lib/ai-edition/store/useChatPromptBus";
import type { useTimeline } from "@/lib/ai-edition/store/useTimeline";
import { packEffectRows } from "@/lib/ai-edition/timeline/effect-lane-packing";
import { MOSAIC_DRAG_MIME, type MosaicStyle } from "@/lib/ai-edition/timeline/mosaic";
import { ventilateSpanAcrossClips } from "@/lib/ai-edition/timeline/region-ventilation";
import { collectSnapTargets, snapPoint, snapSpanMove } from "@/lib/ai-edition/timeline/snapping";
import { coalesceRegionsForRuler } from "@/lib/ai-edition/timeline/timelineMap";
import {
	resolveTimelineSpanToTrim,
	ventilateTimelineSpanToTrims,
} from "@/lib/ai-edition/timeline/trim-mapping";
import {
	type AutoZoomSuggestion,
	buildAutoZoomSuggestionsForClips,
} from "@/lib/ai-edition/timeline/zoom-suggestions";
import { TRANSCRIPTION_FEATURE_ENABLED } from "@/lib/featureFlags";
import { nativeBridgeClient } from "@/native/client";
import { TransportBar } from "../TransportBar";
import type { VideoSource } from "../VirtualPreview";
import styles from "./EditorShellV4.module.css";
import { SmartMarkerLayer, SmartMarkerTools } from "./SmartMarkers";

// The AI option's prompt — sent straight to the chat agent via the prompt-bus.
//
// ponytail: cuts ONLY, deliberately. It used to ask for zooms too ("smart
// zoom-ins on the moments where the cursor dwells… focused on the cursor's
// location"), and the model has no way to do that well: measured on a real 66s
// screencast, every trim it emitted landed strictly inside a true silence with a
// 0.06–0.33s margin and destroyed zero speech, while 7 of its 9 zoom focus points
// missed the actual cursor position in their own window — three of them by more
// than a third of the frame. It places zooms from what the transcript SAYS, not
// from where the pointer WAS. Asking for both in one breath bought misaimed zooms
// at the price of the cuts' credibility, and the cursor-driven wand next to it
// already does the zoom pass from the same telemetry, deterministically.
// Re-widen this when the model can be shown to read the track; the workbench
// scenario `real-wizard-enhance` is what would show it.
const AI_ENHANCE_PROMPT =
	"Cut the dead time in this recording: long pauses, silences, and idle stretches where nothing is being said or done. Keep the pacing tight and natural, and do not cut anything a viewer needs. Apply the edits directly to the timeline.";

type TimelineApi = ReturnType<typeof useTimeline>;

const ASSET_MIME = "application/x-axcut-asset";
const SPLIT_EDGE_GUARD_SEC = 0.001;
const MARQUEE_THRESHOLD_PX = 5;
const EFFECT_LANE_LAYOUT_STORAGE_KEY = "os-editor-timeline-effect-layout";
const SNAP_ENABLED_STORAGE_KEY = "os-editor-timeline-snap";

type EffectLaneLayout = "stacked" | "separated";

function readStoredSnapEnabled(): boolean {
	try {
		return localStorage.getItem(SNAP_ENABLED_STORAGE_KEY) !== "false";
	} catch {
		return true;
	}
}

function readStoredEffectLaneLayout(): EffectLaneLayout {
	try {
		return localStorage.getItem(EFFECT_LANE_LAYOUT_STORAGE_KEY) === "separated"
			? "separated"
			: "stacked";
	} catch {
		return "stacked";
	}
}

// "Nice" ruler steps, from a 20th of a second up to an hour. The one that gets
// used depends on the zoom (see rulerTicks), so the ladder has to cover both a
// 5-second span blown up across the panel and a two-hour recording.
const TICK_STEPS_SEC = [
	0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600,
];
/** Smallest gap two ruler labels may sit at — the step grows until they clear it. */
const MIN_LABEL_GAP_PX = 76;
/** Unlabelled ticks drawn between two labelled ones. */
const MINOR_PER_MAJOR = 5;

// ── lane-pill screen geometry ───────────────────────────────────────
// A pill's width IS its duration — there is no minimum beyond the 1px the CSS
// keeps so a very short region doesn't vanish entirely. The floor used to be
// `max(1.5%, …)` of the whole timeline, a percentage and therefore a DURATION:
// on a 30-minute recording every region shorter than 27 s was drawn as if it
// lasted 27 s, at every zoom level, so agent-placed zooms and trims lied about
// what they covered and touching ones merged into one visual block.
//
// What a pill needs room FOR (two resize handles, a label) is a question about
// its width in PIXELS at the current zoom, which is what pillAffordance answers.
/** Grab-strip width of one resize handle — mirrors .lanePillHandle in the CSS. */
const PILL_HANDLE_PX = 6;
/** Clear body left between two inside-mounted handles. Under this the handles
 *  would meet (or overlap) and a "move" drag would silently become a resize —
 *  the point at which the pill flips to the compact geometry below. */
const PILL_MOVE_PX = 6;
/** Two handles + a grabbable body: the narrowest pill that can host its own
 *  chrome inside its box. */
const PILL_HANDLES_MIN_PX = PILL_HANDLE_PX * 2 + PILL_MOVE_PX;
/**
 * Compact pills keep BOTH affordances by moving the chrome outside the box:
 * handle | gap | «the pill» | gap | handle. The gaps belong to the move target
 * (the pill's ::after strip widens by exactly this much), so even a 1px pill
 * offers ~8px to grab for a move and 6px on each side to resize — at every zoom,
 * at every duration. Mirrors .lanePillCompact in the CSS.
 */
const PILL_MOVE_GAP_PX = 4;
/** Offset of an outside-mounted handle from the pill's edge. */
const PILL_HANDLE_OUT_PX = PILL_HANDLE_PX + PILL_MOVE_GAP_PX;
/** Icon (11px) + the pill's own padding (15px): below this, content is pure
 *  overflow — the lane's colour already says which kind it is, and the title
 *  attribute still gives the value on hover. */
const PILL_CONTENT_MIN_PX = 34;
/** Edge-snap radius while dragging a pill, in screen px. */
const PILL_SNAP_PX = 8;
/** A click on the zoom lane always creates one second of zoom. */
const CLICK_ZOOM_DURATION_SEC = 1;
/** Visual separation between two clip cards. Taken off each clip's own width
 *  (see .tlClip) rather than inserted between them, so it cannot displace the
 *  clips that follow — which is what a flex `gap` did, once per junction. */
const CLIP_GUTTER_PX = 6;
/**
 * Keep clip cards and waveform work warm just outside the viewport so a short
 * pan does not make them pop in. Far-away cards are omitted completely: their
 * absolute timeline geometry is deterministic, so they do not need placeholder
 * DOM to preserve layout.
 */
const WAVEFORM_OVERSCAN_VIEWPORTS = 0.5;
/** Below four 3px bars the waveform communicates no useful shape. */
const MIN_WAVEFORM_WIDTH_PX = 12;
/**
 * Shortest region a resize may leave behind — the storage grid itself (regions
 * are `Math.round`ed to whole ms, and coalesceRegionsForRuler's epsilon is 1 ms),
 * so nothing rounds away to a zero-length row. It replaced a flat 0.2 s floor,
 * which quietly refused the last 200 ms of every trim however far you zoomed in.
 * How SHORT a region can be is a data question; how PRECISELY you can aim at one
 * is the zoom's business, and the two were conflated.
 */
const MIN_REGION_SEC = 0.001;

/**
 * How a pill's chrome is laid out at its current on-screen size.
 *
 * `compact` — the box is too narrow to hold handles AND a draggable body, so the
 * handles mount outside it (see PILL_MOVE_GAP_PX). Nothing is lost: move and
 * resize both stay reachable at any width and any zoom, the pill just stops
 * containing its own controls.
 *
 * `pxPerSec <= 0` means the panel hasn't been measured yet (first paint, jsdom).
 * Assume roomy rather than reflowing every pill's chrome for one frame.
 */
export function pillAffordance(
	durSec: number,
	pxPerSec: number,
): { compact: boolean; roomForLabel: boolean } {
	const widthPx = pxPerSec > 0 ? durSec * pxPerSec : Number.POSITIVE_INFINITY;
	const compact = widthPx < PILL_HANDLES_MIN_PX;
	// `!compact &&` is load-bearing, not belt-and-braces: .lanePillCompact turns
	// overflow visible (it has to, its handles hang outside the box), so a compact
	// pill that rendered a label would spill it across the lane with nothing to
	// clip it. Today PILL_CONTENT_MIN_PX > PILL_HANDLES_MIN_PX makes that
	// impossible; this makes it impossible whatever those two numbers become.
	return { compact, roomForLabel: !compact && widthPx >= PILL_CONTENT_MIN_PX };
}

// Ruler tick label. Precision follows the step: whole seconds read as a clean
// M:SS, but once the ruler is zoomed past one tick per second the fraction is
// the only thing telling two labels apart.
function fmtTick(sec: number, stepSec: number): string {
	if (!Number.isFinite(sec) || sec < 0) sec = 0;
	const digits = stepSec < 0.5 ? 2 : stepSec < 1 ? 1 : 0;
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	const s = sec % 60;
	if (h > 0) {
		const mm = String(m).padStart(2, "0");
		const ss = String(Math.floor(s)).padStart(2, "0");
		return `${h}:${mm}:${ss}`;
	}
	if (digits > 0) {
		const [whole, frac] = s.toFixed(digits).split(".");
		return `${m}:${whole.padStart(2, "0")}.${frac}`;
	}
	return `${m}:${String(Math.round(s)).padStart(2, "0")}`;
}

interface RulerTick {
	sec: number;
	major: boolean;
}

interface PlayheadOverlayProps {
	/** Full timeline length in seconds — the denominator for the playhead's percentage. */
	totalSec: number;
	/** Live scrub position, when a drag is in flight. Takes precedence over the store. */
	overrideTimeSec: number | null;
	canvasStyle: React.CSSProperties;
	onPointerDown: (e: ReactPointerEvent) => void;
	playheadRef?: React.MutableRefObject<HTMLDivElement | null>;
}

/**
 * The playhead reads `currentTimeSec` from the store ITSELF instead of taking it
 * as a prop from V4Timeline.
 *
 * It is the only animated element on the timeline — everything around it (clips,
 * waveforms, ruler, lane pills) is static during playback. Threading the playhead
 * position down as a prop meant V4Timeline (and, above it, NewEditorShell) had to
 * re-render on every one of the ~60 store writes per second that playback
 * produces, just to move this one line: React had to render and commit the whole
 * editor before the playhead's DOM node moved, and any frame where that took
 * longer than ~16 ms showed up as visible playhead stutter.
 *
 * The subscription writes the leaf's `left` style directly, so playback ticks
 * do not enter React's render/commit path at all. React still owns scrub
 * overrides and structural changes such as timeline zoom/pan.
 */
const PlayheadOverlay = memo(function PlayheadOverlay({
	totalSec,
	overrideTimeSec,
	canvasStyle,
	onPointerDown,
	playheadRef,
}: PlayheadOverlayProps) {
	const elementRef = useRef<HTMLDivElement | null>(null);
	const overrideTimeRef = useRef(overrideTimeSec);
	const totalSecRef = useRef(totalSec);
	overrideTimeRef.current = overrideTimeSec;
	totalSecRef.current = totalSec;
	const updatePosition = useCallback((timeSec: number, denominator = totalSecRef.current) => {
		const element = elementRef.current;
		if (!element) return;
		const pct = denominator > 0 ? (timeSec / denominator) * 100 : 0;
		element.style.left = `${pct}%`;
	}, []);
	const bindPlayhead = useCallback(
		(element: HTMLDivElement | null) => {
			elementRef.current = element;
			if (playheadRef) playheadRef.current = element;
			if (element) {
				updatePosition(overrideTimeRef.current ?? useProjectStore.getState().currentTimeSec);
			}
		},
		[playheadRef, updatePosition],
	);
	useEffect(() => {
		updatePosition(overrideTimeSec ?? useProjectStore.getState().currentTimeSec, totalSec);
	}, [overrideTimeSec, totalSec, updatePosition]);
	useEffect(
		() =>
			useProjectStore.subscribe((state, previousState) => {
				if (state.currentTimeSec === previousState.currentTimeSec) return;
				if (overrideTimeRef.current !== null) return;
				updatePosition(state.currentTimeSec);
			}),
		[updatePosition],
	);
	return (
		<div className={styles.tlPlayheadLayer} aria-hidden>
			<div className={styles.tlCanvas} style={canvasStyle}>
				<div ref={bindPlayhead} data-timeline-playhead className={styles.tlPlayhead}>
					<span
						className={styles.tlPlayheadHead}
						style={{ pointerEvents: "auto", cursor: "grab" }}
						onPointerDown={(e) => {
							e.stopPropagation();
							onPointerDown(e);
						}}
					/>
				</div>
			</div>
		</div>
	);
});

// Waveform preview bars inside a timeline clip. Derived from peaks data;
// asset only decode once. Renders nothing while decoding or if the source has
// no audio track, so the clip pill just shows its label until peaks arrive.
const ClipWaveform = memo(function ClipWaveform({
	videoUrl,
	assetDurationSec,
	sourceStartSec,
	sourceEndSec,
	renderedWidthPx,
}: {
	videoUrl: string | undefined;
	assetDurationSec: number | undefined;
	sourceStartSec: number;
	sourceEndSec: number;
	/** Width of this clip card at the current timeline zoom. */
	renderedWidthPx: number;
}) {
	// The duration is what tells `useAudioPeaks` whether this recording is small
	// enough to decode whole — the file's byte size does not, on compressed video.
	const peaks = useAudioPeaks(videoUrl, assetDurationSec);
	const bars = useMemo(() => {
		if (!peaks || peaks.length === 0 || !assetDurationSec) return null;
		const totalBlocks = Math.floor(peaks.length / 2);
		if (totalBlocks === 0) return null;
		const blocksPerSec = totalBlocks / assetDurationSec;
		const startBlock = Math.max(0, Math.floor(sourceStartSec * blocksPerSec));
		const endBlock = Math.min(totalBlocks, Math.ceil(sourceEndSec * blocksPerSec));
		const rangeBlocks = Math.max(1, endBlock - startBlock);
		// Never make more bars than the card can display. Duration-only sizing used
		// to give every short/narrow clip at least 20 spans and long clips up to 400,
		// even when those spans collapsed into the same few screen pixels. This cap
		// keeps the useful temporal density while avoiding invisible DOM work in
		// large, zoomed-out projects.
		const temporalBarCount = Math.max(4, Math.round((sourceEndSec - sourceStartSec) * 8));
		const pixelBarCount = Math.max(4, Math.floor(renderedWidthPx / 3));
		const barCount = Math.min(400, temporalBarCount, pixelBarCount);
		const result: number[] = [];
		for (let i = 0; i < barCount; i++) {
			const blockStart = startBlock + Math.floor((i / barCount) * rangeBlocks);
			const blockEnd = Math.max(
				blockStart + 1,
				startBlock + Math.floor(((i + 1) / barCount) * rangeBlocks),
			);
			let amp = 0;
			for (let b = blockStart; b < blockEnd && b < totalBlocks; b++) {
				const lo = Math.abs(peaks[b * 2] ?? 0);
				const hi = Math.abs(peaks[b * 2 + 1] ?? 0);
				amp = Math.max(amp, lo, hi);
			}
			result.push(amp);
		}
		return result;
	}, [peaks, assetDurationSec, sourceStartSec, sourceEndSec, renderedWidthPx]);

	if (!bars) return null;
	return (
		<div aria-hidden className={styles.tlWave}>
			{bars.map((h, bi) => (
				<span
					key={bi}
					style={{
						height: `${Math.max(8, Math.round(h * 100))}%`,
						opacity: (0.5 + h * 0.5).toFixed(2),
					}}
				/>
			))}
		</div>
	);
});

interface LanePill {
	id: string;
	kind: "annotation" | "speed" | "trim" | "zoom" | "cameraFullscreen" | "tilt3d" | "mosaic";
	start: number;
	end: number;
	label: string;
	/** Underlying row ids this pill represents — >1 for a coalesced trim group. */
	sourceIds: string[];
}

/** First pill whose end can overlap `startSec` in a start-sorted collection. */
function firstOverlappingPill(pills: LanePill[], startSec: number): number {
	let low = 0;
	let high = pills.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (pills[mid].end < startSec) low = mid + 1;
		else high = mid;
	}
	return low;
}

/**
 * Return only the ruler pills near the visible window. The coalesced list is
 * start-sorted, so panning/zooming reads the small visible slice instead of
 * scanning every project region. Forced ids are resolved against `sourceIds`:
 * selecting a non-leading fragment must retain the one pill that represents it.
 */
function visibleLanePills(
	pills: LanePill[],
	startSec: number,
	endSec: number,
	forcedIds: ReadonlySet<string>,
	pillBySourceId: ReadonlyMap<string, LanePill>,
): LanePill[] {
	const visible: LanePill[] = [];
	const included = new Set<string>();
	for (let index = firstOverlappingPill(pills, startSec); index < pills.length; index++) {
		const pill = pills[index];
		if (pill.start > endSec) break;
		visible.push(pill);
		included.add(pill.id);
	}
	if (forcedIds.size === 0) return visible;
	for (const sourceId of forcedIds) {
		const pill = pillBySourceId.get(sourceId);
		if (!pill) continue;
		if (included.has(pill.id)) continue;
		visible.push(pill);
		included.add(pill.id);
	}
	return visible.sort((a, b) => a.start - b.start);
}

function laneClass(kind: LanePill["kind"]): string {
	return kind === "annotation"
		? styles.laneAnnotation
		: kind === "speed"
			? styles.laneSpeed
			: kind === "trim"
				? styles.laneTrim
				: kind === "cameraFullscreen"
					? styles.laneCameraFullscreen
					: kind === "tilt3d"
						? styles.laneTilt3D
						: kind === "mosaic"
							? styles.laneMosaic
							: styles.laneZoom;
}

function PillKindIcon({ kind }: { kind: LanePill["kind"] }) {
	return kind === "annotation" ? (
		<MessageSquare size={11} />
	) : kind === "speed" ? (
		<Clock size={11} />
	) : kind === "trim" ? (
		<Scissors size={11} />
	) : kind === "cameraFullscreen" ? (
		<Maximize2 size={11} />
	) : kind === "tilt3d" ? (
		<Box size={11} />
	) : kind === "mosaic" ? (
		<Grid3x3 size={11} />
	) : (
		<ZoomIn size={11} />
	);
}

interface TimelinePillSegmentProps {
	pill: LanePill;
	segStartPct: number;
	segWidthPct: number;
	durationSec: number;
	pxPerSec: number;
	shiftPx: number;
	immediate: boolean;
	showContent: boolean;
	interactive: boolean;
	selected: boolean;
	clipDragActive: boolean;
	suppressLeftSeam: boolean;
	suppressRightSeam: boolean;
	onStartDrag: (event: ReactPointerEvent, pill: LanePill, mode: "move" | "l" | "r") => void;
}

const TimelinePillSegment = memo(
	function TimelinePillSegment({
		pill,
		segStartPct,
		segWidthPct,
		durationSec,
		pxPerSec,
		shiftPx,
		immediate,
		showContent,
		interactive,
		selected,
		clipDragActive,
		suppressLeftSeam,
		suppressRightSeam,
		onStartDrag,
	}: TimelinePillSegmentProps) {
		const { compact, roomForLabel } = pillAffordance(durationSec, pxPerSec);
		return (
			<div
				role={interactive ? "button" : undefined}
				tabIndex={interactive ? 0 : undefined}
				data-pill-id={interactive ? pill.id : undefined}
				data-pill-kind={interactive ? pill.kind : undefined}
				className={`${styles.lanePill} ${laneClass(pill.kind)}${
					compact ? ` ${styles.lanePillCompact}` : ""
				}${interactive && selected ? ` ${styles.lanePillSel}` : ""}`}
				style={{
					left: `${segStartPct}%`,
					width: `${segWidthPct}%`,
					transform: shiftPx ? `translateX(${shiftPx}px)` : undefined,
					transition: !clipDragActive
						? undefined
						: immediate
							? "none"
							: "transform 150ms cubic-bezier(0.2, 0, 0, 1)",
					...(suppressLeftSeam
						? { borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeftWidth: 0 }
						: {}),
					...(suppressRightSeam
						? { borderTopRightRadius: 0, borderBottomRightRadius: 0, borderRightWidth: 0 }
						: {}),
				}}
				onPointerDown={interactive ? (event) => onStartDrag(event, pill, "move") : undefined}
				title={pill.label}
			>
				{interactive ? (
					<span
						className={styles.lanePillHandle}
						style={{ left: compact ? -PILL_HANDLE_OUT_PX : 0 }}
						onPointerDown={(event) => onStartDrag(event, pill, "l")}
					/>
				) : null}
				{showContent && roomForLabel ? (
					<span className={styles.lanePillContent}>
						<PillKindIcon kind={pill.kind} />
						<span className={styles.lanePillLabel}>{pill.label}</span>
					</span>
				) : null}
				{interactive ? (
					<span
						className={styles.lanePillHandle}
						style={{ right: compact ? -PILL_HANDLE_OUT_PX : 0 }}
						onPointerDown={(event) => onStartDrag(event, pill, "r")}
					/>
				) : null}
			</div>
		);
	},
	(prev, next) =>
		prev.pill.id === next.pill.id &&
		prev.pill.kind === next.pill.kind &&
		prev.pill.start === next.pill.start &&
		prev.pill.end === next.pill.end &&
		prev.pill.label === next.pill.label &&
		prev.pill.sourceIds.length === next.pill.sourceIds.length &&
		prev.pill.sourceIds.every((id, index) => id === next.pill.sourceIds[index]) &&
		prev.segStartPct === next.segStartPct &&
		prev.segWidthPct === next.segWidthPct &&
		prev.durationSec === next.durationSec &&
		prev.pxPerSec === next.pxPerSec &&
		prev.shiftPx === next.shiftPx &&
		prev.immediate === next.immediate &&
		prev.showContent === next.showContent &&
		prev.interactive === next.interactive &&
		prev.selected === next.selected &&
		prev.clipDragActive === next.clipDragActive &&
		prev.suppressLeftSeam === next.suppressLeftSeam &&
		prev.suppressRightSeam === next.suppressRightSeam &&
		prev.onStartDrag === next.onStartDrag,
);

interface TimelineClipCardProps {
	clip: AxcutClip;
	leftPct: number;
	widthPct: number;
	label: string;
	videoUrl: string | undefined;
	assetDurationSec: number | undefined;
	renderedWidthPx: number;
	renderWaveform: boolean;
	selected: boolean;
	dragging: boolean;
	transform: string | undefined;
	splitMode: boolean;
	dragTitle: string;
	editTitle: string;
	deleteTitle: string;
	onStartDrag: (event: ReactPointerEvent, clip: AxcutClip) => void;
	onClick: (event: ReactMouseEvent, clip: AxcutClip) => void;
	onDoubleClick: (event: ReactMouseEvent, clip: AxcutClip) => void;
	onContextMenu: (event: ReactMouseEvent, clip: AxcutClip) => void;
	onEdit: (clip: AxcutClip) => void;
	onRemove: (clipId: string) => void;
}

const TimelineClipCard = memo(function TimelineClipCard({
	clip,
	leftPct,
	widthPct,
	label,
	videoUrl,
	assetDurationSec,
	renderedWidthPx,
	renderWaveform,
	selected,
	dragging,
	transform,
	splitMode,
	dragTitle,
	editTitle,
	deleteTitle,
	onStartDrag,
	onClick,
	onDoubleClick,
	onContextMenu,
	onEdit,
	onRemove,
}: TimelineClipCardProps) {
	const durationSec = clip.timelineEndSec - clip.timelineStartSec;
	return (
		<div
			data-clip-id={clip.id}
			className={`${styles.tlClip}${selected ? ` ${styles.tlClipSel}` : ""}${
				dragging ? ` ${styles.tlClipDragging}` : ""
			}`}
			style={{
				left: `${leftPct}%`,
				width: `calc(${widthPct}% - ${CLIP_GUTTER_PX}px)`,
				transform,
			}}
			onPointerDown={(event) => onStartDrag(event, clip)}
			onClick={(event) => onClick(event, clip)}
			onDoubleClick={(event) => onDoubleClick(event, clip)}
			onContextMenu={(event) => onContextMenu(event, clip)}
			title={splitMode ? undefined : dragTitle}
		>
			{renderWaveform ? (
				<ClipWaveform
					videoUrl={videoUrl}
					assetDurationSec={assetDurationSec}
					sourceStartSec={clip.sourceStartSec}
					sourceEndSec={clip.sourceEndSec ?? clip.sourceStartSec + durationSec}
					renderedWidthPx={renderedWidthPx}
				/>
			) : null}
			<div className={styles.tlClipLabel}>
				<span
					className={styles.tlClipIcon}
					data-no-clip-drag
					title={editTitle}
					onClick={(event) => {
						event.stopPropagation();
						onEdit(clip);
					}}
				>
					<Pencil size={9} />
				</span>
				<span className={styles.tlClipName}>{label}</span>
			</div>
			{selected ? (
				<button
					type="button"
					data-no-clip-drag
					className={styles.tlClipDelete}
					title={deleteTitle}
					aria-label={deleteTitle}
					onClick={(event) => {
						event.stopPropagation();
						onRemove(clip.id);
					}}
				>
					<Trash2 size={13} />
				</button>
			) : null}
		</div>
	);
});

export function V4Timeline({
	onOpenSettings,
	tl,
	setCurrentTime,
	variant = "edit",
	onDropAsset,
	videoSources = [],
	playing,
	onTogglePlay,
	onPrevClip,
	onNextClip,
	onEditClip,
}: {
	onOpenSettings?: () => void;
	tl: TimelineApi;
	setCurrentTime: (sec: number, previewEndSec?: number) => void;
	variant?: "edit" | "media";
	onDropAsset?: (assetId: string, insertIndex?: number) => void;
	videoSources?: VideoSource[];
	playing: boolean;
	onTogglePlay: () => void;
	onPrevClip: () => void;
	onNextClip: () => void;
	/** Opens the (now single, shell-level) EditClipModal for this clip —
	 * trim in/out and crop both live there per-clip. */
	onEditClip: (clip: AxcutClip) => void;
}) {
	const t = useScopedT("timeline");
	const te = useScopedT("editor");
	const tracksRef = useRef<HTMLDivElement | null>(null);
	// The transformed canvas is the true timeline coordinate frame — clips, pills
	// and the playhead are all positioned inside it. Time↔x math must measure THIS
	// (not the padded/scrollbar-inset tracks box), else clicks map to the wrong
	// time and the mapping drifts as the scrollbar appears/disappears.
	const canvasRef = useRef<HTMLDivElement | null>(null);
	const navRef = useRef<HTMLDivElement | null>(null);
	const clipsRef = useRef<HTMLDivElement | null>(null);
	// True while a clip pointer-drag actually moved the pointer past the
	// threshold, so the click fired on pointerup selects nothing (a drag is
	// not a select). Reset at the start of each new clip pointerdown.
	const didClipDragRef = useRef(false);
	const [nav, setNav] = useState({ start: 0, end: 1 });
	const navStateRef = useRef(nav);
	navStateRef.current = nav;
	const [effectLaneLayout, setEffectLaneLayout] = useState<EffectLaneLayout>(
		readStoredEffectLaneLayout,
	);
	const [snapEnabled, setSnapEnabled] = useState<boolean>(readStoredSnapEnabled);
	const toggleSnapEnabled = useCallback(() => {
		setSnapEnabled((prev) => {
			const next = !prev;
			try {
				localStorage.setItem(SNAP_ENABLED_STORAGE_KEY, String(next));
			} catch {
				/* ignore storage errors in restricted contexts */
			}
			return next;
		});
	}, []);
	const [expandedSeparatedLanes, setExpandedSeparatedLanes] = useState<{
		tilt3d: boolean;
		mosaic: boolean;
	}>({ tilt3d: false, mosaic: false });
	const toggleEffectLaneLayout = useCallback(() => {
		setEffectLaneLayout((prev) => {
			const next: EffectLaneLayout = prev === "stacked" ? "separated" : "stacked";
			try {
				localStorage.setItem(EFFECT_LANE_LAYOUT_STORAGE_KEY, next);
			} catch {
				/* ignore storage errors in restricted contexts */
			}
			return next;
		});
	}, []);
	// On-screen width of one full (unzoomed) timeline, in px. The ruler needs it
	// to pick a tick step that reads at THIS panel size — a step that looks right
	// on a wide window crams into an unreadable smear on a narrow one.
	const [viewportWidthPx, setViewportWidthPx] = useState(0);
	const [assetDropSlot, setAssetDropSlot] = useState<{
		index: number;
		leftPct: number;
	} | null>(null);
	const [clipContextMenu, setClipContextMenu] = useState<{
		clip: AxcutClip;
		x: number;
		y: number;
	} | null>(null);
	const assetTranscriptions = useAssetTranscriptions();
	const requestAssetTranscription = useTranscriptionStore((s) => s.request);
	const requestTimelineTranscripts = useTranscriptionStore((s) => s.requestTimelineTranscripts);
	const [snapPct, setSnapPct] = useState<number | null>(null);
	const [marqueeBox, setMarqueeBox] = useState<{
		left: number;
		top: number;
		width: number;
		height: number;
	} | null>(null);
	const suppressNextLaneClickRef = useRef(false);
	// Live clip-reorder drag: the dragged clip follows the pointer directly
	// (pointerDeltaX, no transition) while every clip between its origin and
	// live target slides sideways by the dragged clip's own width+gap (with
	// a CSS transition) to open a visible gap at the drop point — a manual
	// FLIP-style reorder rather than a static insertion line.
	const [clipDrag, setClipDrag] = useState<{
		id: string;
		from: number;
		target: number;
		pointerDeltaX: number;
		shiftPx: number;
	} | null>(null);
	const [splitMode, setSplitMode] = useState(false);
	// Pointer hover is a presentation-only affordance. Keeping its position in
	// React state made every pointer frame re-run this entire timeline — ruler,
	// clips, pills and waveform windows included. The guide is now an imperative
	// leaf: pointer frames only touch its two DOM properties (`left` and
	// `hidden`), while React still owns its structure and split-mode classes.
	const pointerGuideLayerRef = useRef<HTMLDivElement | null>(null);
	const pointerGuideElRef = useRef<HTMLDivElement | null>(null);
	const pointerGuideRafRef = useRef(0);
	const pendingPointerGuideXRef = useRef<number | null>(null);
	const bindPointerGuideLayer = useCallback((element: HTMLDivElement | null) => {
		pointerGuideLayerRef.current = element;
		if (element) element.hidden = true;
	}, []);
	// This large component only needs one persisted boolean. Subscribing it to the
	// transient settings overlay made every inspector slider frame rebuild the full timeline.
	const autoFocusAll = useProjectStore((state) => getEditorSettings(state.document).autoFocusAll);
	// Auto-focus follows the cursor, and a camera-only (口播) take has none — the
	// toggle would only ever switch an invisible feature off and on.
	const isCameraOnly = useProjectStore(
		(state) => getEditorSettings(state.document).recordingMode === "camera-only",
	);
	const highlightedSpan = useProjectStore((state) => state.highlightedSpan);
	const [autoEnhanceOpen, setAutoEnhanceOpen] = useState(false);
	const [autoBusy, setAutoBusy] = useState(false);
	// The AI cut pass reads the transcript, and the transcript is produced in the
	// background (see transcriptionStore). Until it is there, the entry says why
	// rather than handing the agent a prompt it cannot honour — the failure mode
	// that made this button the wrong first click for a new user.
	const transcriptGate = useTimelineTranscriptGate();
	const smartCutsBlocked = transcriptGate.state !== "ready";
	const smartCutsHint =
		transcriptGate.state === "pending"
			? t("toolbar.smartCutsWaiting")
			: transcriptGate.state === "ready"
				? t("toolbar.smartZoomsAndCutsHint")
				: transcriptGate.reason === "no-audio"
					? t("toolbar.smartCutsNoAudio")
					: transcriptGate.reason === "no-speech"
						? t("toolbar.smartCutsNoSpeech")
						: transcriptGate.reason === "failed"
							? t("toolbar.smartCutsFailed")
							: t("toolbar.smartCutsNeedsTranscript");

	const clips = tl.clips;
	// Clip rendering is a hot path while arranging large projects. Looking up an
	// asset/source with Array.find inside every clip made each render quadratic
	// in the common case where every clip has its own asset.
	const assetById = useMemo(
		() => new Map(tl.assets.map((asset) => [asset.id, asset])),
		[tl.assets],
	);
	const videoUrlByAssetId = useMemo(
		() => new Map(videoSources.map((source) => [source.id, source.src])),
		[videoSources],
	);
	const clipById = useMemo(() => new Map(clips.map((clip) => [clip.id, clip])), [clips]);
	const total = useMemo(
		() =>
			Math.max(
				1,
				clips.reduce((m, c) => Math.max(m, c.timelineEndSec), 0),
			),
		[clips],
	);
	const pctOf = useCallback((sec: number) => (sec / total) * 100, [total]);
	const showLanes = variant === "edit";

	useEffect(() => {
		if (!showLanes) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable)
			) {
				return;
			}
			if (event.key === "n" || event.key === "N") {
				event.preventDefault();
				toggleSnapEnabled();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [showLanes, toggleSnapEnabled]);

	useEffect(() => {
		if (!splitMode) return;
		const exitSplitMode = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			setSplitMode(false);
		};
		window.addEventListener("keydown", exitSplitMode);
		return () => window.removeEventListener("keydown", exitSplitMode);
	}, [splitMode]);

	useEffect(
		() => () => {
			if (pointerGuideRafRef.current !== 0) cancelAnimationFrame(pointerGuideRafRef.current);
		},
		[],
	);

	const timelineTimeAtClientX = useCallback(
		(clientX: number): number | null => {
			const canvas = canvasRef.current;
			if (!canvas) return null;
			const rect = canvas.getBoundingClientRect();
			if (rect.width <= 0) return null;
			return Math.min(total, Math.max(0, ((clientX - rect.left) / rect.width) * total));
		},
		[total],
	);

	// The visible fraction of the timeline, and what one second is worth on screen
	// at that zoom. Every screen-space rule below — ruler step, pill affordances,
	// snap radius — goes through this instead of being written as a fraction of
	// `total`, which is a duration in disguise and so scales with the recording.
	const navSpan = Math.max(0.02, nav.end - nav.start);
	const pxPerSec = viewportWidthPx / navSpan / total;
	const waveformWindow = useMemo(() => {
		const overscan = navSpan * WAVEFORM_OVERSCAN_VIEWPORTS;
		return {
			startSec: Math.max(0, (nav.start - overscan) * total),
			endSec: Math.min(total, (nav.end + overscan) * total),
		};
	}, [nav.start, nav.end, navSpan, total]);
	const visibleClips = useMemo(() => {
		const forcedIds = new Set<string>();
		if (tl.clipSelection) forcedIds.add(tl.clipSelection);
		for (const id of tl.clipMultiSelection ?? []) forcedIds.add(id);
		if (clipDrag) {
			forcedIds.add(clipDrag.id);
			// These siblings carry an optimistic transform during reorder. Keep the
			// whole affected range alive even if the pointer crosses the viewport
			// edge, otherwise the open gap would disappear while autoscrolling/panning.
			const from = Math.min(clipDrag.from, clipDrag.target);
			const to = Math.max(clipDrag.from, clipDrag.target);
			for (let index = from; index <= to; index++) {
				const clip = clips[index];
				if (clip) forcedIds.add(clip.id);
			}
		}
		return clips.flatMap((clip, index) =>
			forcedIds.has(clip.id) ||
			(clip.timelineEndSec >= waveformWindow.startSec &&
				clip.timelineStartSec <= waveformWindow.endSec)
				? [{ clip, index }]
				: [],
		);
	}, [
		clips,
		waveformWindow.startSec,
		waveformWindow.endSec,
		tl.clipSelection,
		tl.clipMultiSelection,
		clipDrag,
	]);
	// ── region lanes ────────────────────────────────────────────────
	// Zoom regions carry distinct per-instance content (depth/focus) that two
	// touching-but-different regions must not silently merge into one.
	// Pills follow the universal merge rule (timelineMap): regions of the same kind whose
	// PROPERTIES are equal and whose spans touch render as ONE pill, however they came to be
	// adjacent. Different properties never merge (and cannot overlap — they repel on edit).
	const zoomPills = useMemo(
		(): LanePill[] =>
			coalesceRegionsForRuler(tl.zoomRegions).map((p) => ({
				id: p.ids[0],
				kind: "zoom",
				start: p.start,
				end: p.end,
				// Matches RightPanelStack's effectiveZoomScale: a custom scale (from the
				// slider) overrides the depth preset; otherwise show the depth's actual
				// preset value, not a fabricated linear approximation of it.
				label: `${(p.member.customScale ?? ZOOM_DEPTH_SCALES[p.member.depth]).toFixed(2)}×`,
				sourceIds: p.ids,
			})),
		[tl.zoomRegions],
	);
	const zoomPillBySourceId = useMemo(() => {
		const index = new Map<string, LanePill>();
		for (const pill of zoomPills) {
			for (const sourceId of pill.sourceIds) index.set(sourceId, pill);
		}
		return index;
	}, [zoomPills]);
	const [mosaicDropOver, setMosaicDropOver] = useState(false);
	const tiltPills = useMemo(
		(): LanePill[] =>
			coalesceRegionsForRuler(tl.tilt3DRegions ?? []).map((p) => {
				const maxAngle = Math.round(
					Math.max(
						Math.abs(p.member.rotationX),
						Math.abs(p.member.rotationY),
						Math.abs(p.member.rotationZ),
					),
				);
				return {
					id: p.ids[0],
					kind: "tilt3d",
					start: p.start,
					end: p.end,
					label: `3D ${maxAngle}°`,
					sourceIds: p.ids,
				};
			}),
		[tl.tilt3DRegions],
	);
	const tiltPillBySourceId = useMemo(() => {
		const index = new Map<string, LanePill>();
		for (const pill of tiltPills) {
			for (const sourceId of pill.sourceIds) index.set(sourceId, pill);
		}
		return index;
	}, [tiltPills]);
	const mosaicPills = useMemo(
		(): LanePill[] =>
			coalesceRegionsForRuler(tl.mosaicRegions ?? []).map((p) => {
				const styleLabel =
					p.member.style === "blur"
						? t("labels.mosaicBlur")
						: p.member.style === "solid"
							? t("labels.mosaicSolid")
							: t("labels.mosaicPixelate");
				return {
					id: p.ids[0],
					kind: "mosaic",
					start: p.start,
					end: p.end,
					label: styleLabel,
					sourceIds: p.ids,
				};
			}),
		[tl.mosaicRegions, t],
	);
	const mosaicPillBySourceId = useMemo(() => {
		const index = new Map<string, LanePill>();
		for (const pill of mosaicPills) {
			for (const sourceId of pill.sourceIds) index.set(sourceId, pill);
		}
		return index;
	}, [mosaicPills]);
	const annotationPills = useMemo(
		(): LanePill[] =>
			coalesceRegionsForRuler(
				(tl.annotationRegions ?? []).filter((a) => a.annotationSource !== "auto-caption"),
			).map((p) => {
				const label =
					p.member.type === "motion-graphic"
						? `✨ ${p.member.motionGraphicData?.title || p.member.content || te("motion.label")}`
						: p.member.textContent || p.member.content || p.member.type;
				return {
					id: p.ids[0],
					kind: "annotation",
					start: p.start,
					end: p.end,
					label,
					sourceIds: p.ids,
				};
			}),
		[tl.annotationRegions, te],
	);
	const annotationPillBySourceId = useMemo(() => {
		const index = new Map<string, LanePill>();
		for (const pill of annotationPills) {
			for (const sourceId of pill.sourceIds) index.set(sourceId, pill);
		}
		return index;
	}, [annotationPills]);
	const allEffectPills = useMemo(
		() => [...zoomPills, ...tiltPills, ...mosaicPills, ...annotationPills],
		[zoomPills, tiltPills, mosaicPills, annotationPills],
	);
	const stackedEffectRows = useMemo(() => {
		const rows = packEffectRows(allEffectPills);
		return rows.map((rowPills) => {
			const pillBySourceId = new Map<string, LanePill>();
			for (const pill of rowPills) {
				for (const sourceId of pill.sourceIds) pillBySourceId.set(sourceId, pill);
			}
			return { pills: rowPills, pillBySourceId };
		});
	}, [allEffectPills]);
	const hasAnyEffects =
		zoomPills.length > 0 ||
		tiltPills.length > 0 ||
		mosaicPills.length > 0 ||
		annotationPills.length > 0;
	const showTiltLane = tiltPills.length > 0 || expandedSeparatedLanes.tilt3d;
	const showMosaicLane = mosaicPills.length > 0 || expandedSeparatedLanes.mosaic || mosaicDropOver;
	const clampedPlayheadStartSec = useCallback(() => {
		const playhead = useProjectStore.getState().currentTimeSec;
		return Math.min(Math.max(0, playhead), Math.max(0, total - CLICK_ZOOM_DURATION_SEC));
	}, [total]);
	const handleMosaicDragOver = useCallback(
		(event: React.DragEvent) => {
			if (!event.dataTransfer.types.includes(MOSAIC_DRAG_MIME)) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "copy";
			if (!mosaicDropOver) setMosaicDropOver(true);
		},
		[mosaicDropOver],
	);
	const handleMosaicDragLeave = useCallback(() => {
		if (mosaicDropOver) setMosaicDropOver(false);
	}, [mosaicDropOver]);
	const handleMosaicDrop = useCallback(
		(event: React.DragEvent, fallbackToPlayhead = false) => {
			if (!event.dataTransfer.types.includes(MOSAIC_DRAG_MIME)) return;
			event.preventDefault();
			setMosaicDropOver(false);
			const rawStyle = event.dataTransfer.getData(MOSAIC_DRAG_MIME);
			const droppedStyle: MosaicStyle =
				rawStyle === "blur" || rawStyle === "solid" ? rawStyle : "pixelate";
			const droppedSec = fallbackToPlayhead
				? clampedPlayheadStartSec()
				: timelineTimeAtClientX(event.clientX);
			if (droppedSec === null) return;
			const startSec = Math.min(droppedSec, Math.max(0, total - CLICK_ZOOM_DURATION_SEC));
			void tl.addMosaic(CLICK_ZOOM_DURATION_SEC, startSec, { style: droppedStyle });
		},
		[clampedPlayheadStartSec, timelineTimeAtClientX, tl, total],
	);
	// Ruler ticks are chosen from what is actually ON SCREEN, not from the clip
	// length: the canvas is widened by 1/navSpan, so the same recording shows one
	// label per 30s zoomed out and one per tenth of a second zoomed in. The step
	// is the first "nice" one whose on-screen gap clears MIN_LABEL_GAP_PX, which
	// is why the labels never collide however narrow the panel gets.
	const rulerTicks = useMemo((): { step: number; ticks: RulerTick[] } => {
		if (!Number.isFinite(pxPerSec) || pxPerSec <= 0) return { step: 1, ticks: [] };
		const step =
			TICK_STEPS_SEC.find((s) => s * pxPerSec >= MIN_LABEL_GAP_PX) ??
			TICK_STEPS_SEC[TICK_STEPS_SEC.length - 1];
		const minor = step / MINOR_PER_MAJOR;
		// Emit the visible window only (plus a step of margin so a tick never pops
		// in at the edge): at a 50× zoom the full timeline would otherwise be
		// thousands of off-screen nodes re-rendered on every pan.
		const from = Math.max(0, nav.start * total - step);
		const to = Math.min(total, nav.end * total + step);
		const ticks: RulerTick[] = [];
		for (let i = Math.ceil(from / minor - 1e-6); i * minor <= to + 1e-6; i++) {
			ticks.push({ sec: i * minor, major: i % MINOR_PER_MAJOR === 0 });
		}
		return { step, ticks };
	}, [total, nav.start, nav.end, pxPerSec]);

	// Live scrub position. The store write behind it is rAF-throttled (see
	// seekToClientX), so this keeps the playhead and the timecode pinned to the
	// pointer for the frame the store hasn't caught up on yet. Handed down as an
	// override to the two components that read the playhead from the store.
	const [scrubbingTimeSec, setScrubbingTimeSec] = useState<number | null>(null);
	const rafSeekRef = useRef<number>(0);
	const pendingSeekTimeRef = useRef<number | null>(null);

	// ── interactions ────────────────────────────────────────────────
	const playheadElRef = useRef<HTMLDivElement | null>(null);

	const updatePointerGuide = useCallback(
		(clientX: number, altKey = false) => {
			pendingPointerGuideXRef.current = clientX;
			if (pointerGuideRafRef.current !== 0) return;
			pointerGuideRafRef.current = requestAnimationFrame(() => {
				pointerGuideRafRef.current = 0;
				const pendingX = pendingPointerGuideXRef.current;
				pendingPointerGuideXRef.current = null;
				if (pendingX === null) return;
				const rawTimeSec = timelineTimeAtClientX(pendingX);
				const layer = pointerGuideLayerRef.current;
				const guide = pointerGuideElRef.current;
				if (rawTimeSec === null || !layer || !guide) return;
				let timeSec = rawTimeSec;
				if (splitMode && snapEnabled && !altKey && pxPerSec > 0) {
					const targets = collectSnapTargets({
						totalSec: total,
						clips,
						pills: allEffectPills,
						playheadSec: useProjectStore.getState().currentTimeSec,
						includePlayhead: true,
					});
					timeSec = snapPoint(rawTimeSec, targets, PILL_SNAP_PX / pxPerSec).value;
				}
				const canvasWidth = canvasRef.current?.getBoundingClientRect().width ?? 0;
				guide.style.transform = `translate3d(${(timeSec / total) * canvasWidth}px, 0, 0)`;
				layer.hidden = false;
			});
		},
		[allEffectPills, clips, pxPerSec, snapEnabled, splitMode, timelineTimeAtClientX, total],
	);
	const clearPointerGuide = useCallback(() => {
		if (pointerGuideRafRef.current !== 0) {
			cancelAnimationFrame(pointerGuideRafRef.current);
			pointerGuideRafRef.current = 0;
		}
		pendingPointerGuideXRef.current = null;
		if (pointerGuideLayerRef.current) pointerGuideLayerRef.current.hidden = true;
	}, []);

	// Seek timeline position from a clientX pointer position.
	const seekToClientX = useCallback(
		(clientX: number, isImmediate = false, options?: { snap?: boolean }) => {
			// Measure the canvas (the zoomed timeline frame): (clientX - left)/width
			// is the fraction along the FULL timeline under the cursor, so it stays
			// correct under zoom/pan and is unaffected by padding or the scrollbar.
			const el = canvasRef.current;
			if (!el) return;
			const r = el.getBoundingClientRect();
			const rawPct = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
			let targetTime = rawPct * total;

			if (options?.snap && pxPerSec > 0) {
				const targets = collectSnapTargets({
					totalSec: total,
					clips,
					pills: allEffectPills,
					includePlayhead: false,
				});
				const snapped = snapPoint(targetTime, targets, PILL_SNAP_PX / pxPerSec);
				targetTime = Math.min(total, Math.max(0, snapped.value));
				setSnapPct(snapped.snappedTo !== null ? (snapped.snappedTo / total) * 100 : null);
			} else if (options?.snap === false) {
				setSnapPct(null);
			}

			const pct = total > 0 ? targetTime / total : 0;

			// Direct DOM playhead update (0ms latency, zero React re-render overhead)
			if (playheadElRef.current) {
				playheadElRef.current.style.left = `${pct * 100}%`;
			}

			// Optimistic local UI state update
			setScrubbingTimeSec(targetTime);
			pendingSeekTimeRef.current = targetTime;

			if (isImmediate) {
				if (rafSeekRef.current !== 0) {
					cancelAnimationFrame(rafSeekRef.current);
					rafSeekRef.current = 0;
				}
				setCurrentTime(targetTime);
				return;
			}

			// Throttled store update / D3D seek via rAF to avoid IPC flooding
			if (rafSeekRef.current === 0) {
				rafSeekRef.current = requestAnimationFrame(() => {
					rafSeekRef.current = 0;
					if (pendingSeekTimeRef.current !== null) {
						setCurrentTime(pendingSeekTimeRef.current);
					}
				});
			}
		},
		[allEffectPills, clips, pxPerSec, setCurrentTime, total],
	);

	// Mousedown anywhere on the empty timeline (ruler, lanes background, or
	// the playhead head itself) seeks immediately AND arms a scrub drag —
	// a single pointerdown→pointermove→pointerup replaces the old
	// click-only seek, and doubles as the playhead's drag handle since
	// dragging from its exact position is the same math as dragging from
	// anywhere else. Also clears any region selection, closing the
	// selected-element settings pane (FloatingInspector) the way clicking
	// away from a selected element is expected to.
	const startScrub = useCallback(
		(e: ReactPointerEvent) => {
			if (e.button !== 0) return;
			// Screen Studio keeps the playhead still while the blade is armed: the
			// pointer marks a cut location, not a seek request.
			if (splitMode) return;
			// Media has no playhead rendered, so there is nothing to scrub. Guarded
			// here rather than at the three call sites: seeking an invisible cursor
			// would still move `currentTimeSec`, i.e. silently reposition the Edit
			// tab's preview from a screen that shows no time at all.
			if (!showLanes) return;
			const target = e.target as HTMLElement;
			if (target.closest("[data-clip-id]") || target.closest(`.${styles.lanePill}`)) return;
			tl.clearSelection();
			seekToClientX(e.clientX, true);
			// Sonde de fluidité (diagnostic) : marque la fenêtre de drag pour que les
			// intervalles rAF mesurés pendant le scrub soient comptés à part.
			setUiProbeScrubbing(true);
			const move = (ev: PointerEvent) =>
				seekToClientX(ev.clientX, false, { snap: snapEnabled && !ev.altKey });
			const up = () => {
				setUiProbeScrubbing(false);
				setSnapPct(null);
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				if (rafSeekRef.current !== 0) {
					cancelAnimationFrame(rafSeekRef.current);
					rafSeekRef.current = 0;
				}
				if (pendingSeekTimeRef.current !== null) {
					setCurrentTime(pendingSeekTimeRef.current);
					pendingSeekTimeRef.current = null;
				}
				setScrubbingTimeSec(null);
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
		},
		[seekToClientX, tl, setCurrentTime, showLanes, snapEnabled, splitMode],
	);

	// Pointer-down on the tracks surface (including empty lane background):
	// - Dragging past MARQUEE_THRESHOLD_PX draws a rubber-band marquee box and
	//   selects every effect pill intersecting it (Shift+drag adds to selection).
	// - A stationary click on empty space outside lanes clears selection and seeks;
	//   a stationary click inside a lane falls through to the lane's own onClick.
	const startTracksPointer = useCallback(
		(e: ReactPointerEvent) => {
			if (e.button !== 0) return;
			if (splitMode || !showLanes) return;
			const target = e.target as HTMLElement;
			if (target.closest("[data-clip-id]") || target.closest(`.${styles.lanePill}`)) return;
			const tracksEl = tracksRef.current;
			if (!tracksEl) return;

			const startedInLane = Boolean(target.closest(`.${styles.tlLane}`));
			const startClientX = e.clientX;
			const startClientY = e.clientY;
			const additive = e.shiftKey;
			let active = false;

			const updateMarquee = (curClientX: number, curClientY: number) => {
				const rect = tracksEl.getBoundingClientRect();
				const x1 = Math.min(startClientX, curClientX);
				const x2 = Math.max(startClientX, curClientX);
				const y1 = Math.min(startClientY, curClientY);
				const y2 = Math.max(startClientY, curClientY);

				setMarqueeBox({
					left: x1 - rect.left + tracksEl.scrollLeft,
					top: y1 - rect.top + tracksEl.scrollTop,
					width: Math.max(1, x2 - x1),
					height: Math.max(1, y2 - y1),
				});

				const pillEls = tracksEl.querySelectorAll<HTMLElement>("[data-pill-id][data-pill-kind]");
				const matched: Array<{ kind: LanePill["kind"]; id: string }> = [];
				for (const pillEl of pillEls) {
					const pr = pillEl.getBoundingClientRect();
					if (pr.width <= 0 || pr.height <= 0) continue;
					const intersects = pr.right >= x1 && pr.left <= x2 && pr.bottom >= y1 && pr.top <= y2;
					if (!intersects) continue;
					const id = pillEl.dataset.pillId;
					const kind = pillEl.dataset.pillKind as LanePill["kind"] | undefined;
					if (id && kind) matched.push({ kind, id });
				}
				const clipEls = tracksEl.querySelectorAll<HTMLElement>("[data-clip-id]");
				const matchedClips: string[] = [];
				for (const clipEl of clipEls) {
					const cr = clipEl.getBoundingClientRect();
					if (cr.width <= 0 || cr.height <= 0) continue;
					const intersects = cr.right >= x1 && cr.left <= x2 && cr.bottom >= y1 && cr.top <= y2;
					if (!intersects) continue;
					const clipId = clipEl.dataset.clipId;
					if (clipId) matchedClips.push(clipId);
				}
				tl.selectRegions(matched, { additive });
				if (matchedClips.length > 0) {
					tl.selectClips?.(matchedClips, { additive, preserveRegions: true });
				}
			};

			const move = (ev: PointerEvent) => {
				if (!active) {
					if (
						Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) < MARQUEE_THRESHOLD_PX
					) {
						return;
					}
					active = true;
				}
				updateMarquee(ev.clientX, ev.clientY);
			};

			const up = () => {
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				if (active) {
					setMarqueeBox(null);
					suppressNextLaneClickRef.current = true;
					window.setTimeout(() => {
						suppressNextLaneClickRef.current = false;
					}, 0);
					return;
				}
				if (!startedInLane) {
					tl.clearSelection();
					seekToClientX(startClientX, true);
				}
			};

			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
		},
		[seekToClientX, showLanes, splitMode, tl],
	);

	const [activePillDrag, setActivePillDrag] = useState<{
		id: string;
		kind: LanePill["kind"];
		start: number;
		end: number;
	} | null>(null);
	const activePillDragRef = useRef<{
		id: string;
		kind: LanePill["kind"];
		start: number;
		end: number;
	} | null>(null);

	// Drag a lane pill to move it (mode "move", keeps duration) or resize one
	// edge (mode "l"/"r"). Zoom/speed/annotation are timeline-ms; trims map
	// back to source-seconds through their carrying clip.
	const startPillDrag = useCallback(
		(e: ReactPointerEvent, pill: LanePill, dragMode: "move" | "l" | "r") => {
			e.preventDefault();
			e.stopPropagation();
			tl.selectRegion(pill.kind, pill.id, { additive: e.shiftKey });
			// Scale drag deltas against the canvas (full zoomed timeline) width, so a
			// drag tracks the cursor exactly regardless of padding, scrollbar or zoom.
			const el = canvasRef.current;
			if (!el) return;
			const r = el.getBoundingClientRect();
			if (r.width <= 0) return;
			const startX = e.clientX;
			const dur = pill.end - pill.start;
			// A trim can span several clips; it's stored as one source-time entry per
			// covered clip. `trimOwned` are the entry ids this drag controls — seeded
			// from every row the grabbed (possibly already-coalesced) pill represents,
			// then grows as the span reaches into more clips (fresh ids appended).
			// `trimOwned` only grows; ids past the current fragment count are handed
			// to `setTrimEntries` as `dropIds` so a shrinking span deletes the entries
			// it no longer needs.
			const trimOwned: string[] = [...pill.sourceIds];
			// Snap targets: timeline ends, clip boundaries, all other effect pill edges,
			// and the playhead. Radius is in screen px so snapping feels identical at any zoom.
			const snapTargets = collectSnapTargets({
				totalSec: total,
				clips,
				pills: allEffectPills,
				playheadSec: useProjectStore.getState().currentTimeSec,
				includePlayhead: true,
				excludePillId: pill.id,
			});
			// 0 = no snapping while the panel is unmeasured (first paint).
			const snapThresh = pxPerSec > 0 ? PILL_SNAP_PX / pxPerSec : 0;
			let pendingSnapPct: number | null = null;
			const apply = async (start: number, end: number): Promise<void> => {
				const s = Math.max(0, Math.min(end - MIN_REGION_SEC, start));
				const en = Math.min(total, Math.max(s + MIN_REGION_SEC, end));
				if (pill.kind === "zoom") await tl.updateZoomSpan(pill.id, s * 1000, en * 1000);
				else if (pill.kind === "speed") await tl.updateSpeedSpan(pill.id, s * 1000, en * 1000);
				else if (pill.kind === "annotation")
					await tl.updateAnnotationSpan(pill.id, s * 1000, en * 1000);
				else if (pill.kind === "cameraFullscreen")
					await tl.updateCameraFullscreenSpan(pill.id, s * 1000, en * 1000);
				else if (pill.kind === "tilt3d") await tl.updateTilt3DSpan(pill.id, s * 1000, en * 1000);
				else if (pill.kind === "mosaic") await tl.updateMosaicSpan(pill.id, s * 1000, en * 1000);
				else {
					// Trims are stored in source-time per asset but manipulated on the
					// timeline like every other pill. Ventilate the new span across the
					// clips it covers (one source range per clip) — the same primitive
					// zoom/speed/annotation use on reorder, so trims can now be grown
					// across a clip boundary just like a zoom.
					let ranges = ventilateTimelineSpanToTrims(s, en, clips);
					if (ranges.length === 0) {
						// Span sits in a gap / past the end: fall back to the nearest clip.
						const resolved = resolveTimelineSpanToTrim(s, en, clips);
						if (!resolved) return;
						ranges = [resolved];
					}
					// Grow the owned-id list to cover every fragment, keeping ids stable
					// across frames; ids past the current fragment count are dropped.
					while (trimOwned.length < ranges.length) trimOwned.push(createId("trim"));
					const entries = ranges.map((rng, i) => ({ id: trimOwned[i], ...rng }));
					const dropIds = trimOwned.slice(ranges.length);
					await tl.setTrimEntries(entries, dropIds);
				}
			};
			let frame = 0;
			let pendingState: typeof activePillDragRef.current = null;
			activePillDragRef.current = null;
			const commitFrame = () => {
				frame = 0;
				if (pendingState) setActivePillDrag(pendingState);
				setSnapPct(pendingSnapPct);
			};
			const move = (ev: PointerEvent) => {
				const dxSec = ((ev.clientX - startX) / r.width) * total;
				const activeThresh = snapEnabled && !ev.altKey ? snapThresh : 0;
				let ns = pill.start;
				let ne = pill.end;
				if (dragMode === "move") {
					const snapped = snapSpanMove(pill.start + dxSec, dur, total, snapTargets, activeThresh);
					ns = snapped.start;
					ne = snapped.end;
					pendingSnapPct = snapped.snappedTo !== null ? (snapped.snappedTo / total) * 100 : null;
				} else if (dragMode === "l") {
					const snapped = snapPoint(pill.start + dxSec, snapTargets, activeThresh);
					ns = Math.max(0, Math.min(pill.end - MIN_REGION_SEC, snapped.value));
					ne = pill.end;
					pendingSnapPct = snapped.snappedTo !== null ? (snapped.snappedTo / total) * 100 : null;
				} else {
					const snapped = snapPoint(pill.end + dxSec, snapTargets, activeThresh);
					ns = pill.start;
					ne = Math.min(total, Math.max(pill.start + MIN_REGION_SEC, snapped.value));
					pendingSnapPct = snapped.snappedTo !== null ? (snapped.snappedTo / total) * 100 : null;
				}
				const nextState = { id: pill.id, kind: pill.kind, start: ns, end: ne };
				activePillDragRef.current = nextState;
				pendingState = nextState;
				if (frame === 0) frame = requestAnimationFrame(commitFrame);
			};
			const up = () => {
				if (frame !== 0) {
					cancelAnimationFrame(frame);
					frame = 0;
				}
				setSnapPct(null);
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				const finalDrag = activePillDragRef.current;
				if (finalDrag) {
					void apply(finalDrag.start, finalDrag.end).finally(() => {
						if (activePillDragRef.current === finalDrag) {
							activePillDragRef.current = null;
							setActivePillDrag(null);
						}
					});
				} else {
					activePillDragRef.current = null;
					setActivePillDrag(null);
				}
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
		},
		[allEffectPills, clips, pxPerSec, snapEnabled, tl, total],
	);

	const startNavDrag = useCallback(
		(mode: "left" | "right" | "pan", e: ReactPointerEvent) => {
			e.preventDefault();
			e.stopPropagation();
			const r = navRef.current?.getBoundingClientRect();
			if (!r || r.width <= 0) return;
			const startX = e.clientX;
			const s0 = nav.start;
			const e0 = nav.end;
			let frame = 0;
			let pendingNav: { start: number; end: number } | null = null;
			const commitFrame = () => {
				frame = 0;
				if (pendingNav) setNav(pendingNav);
			};
			const move = (ev: PointerEvent) => {
				const dx = (ev.clientX - startX) / r.width;
				let start = s0;
				let end = e0;
				if (mode === "left") start = Math.min(e0 - 0.05, Math.max(0, s0 + dx));
				else if (mode === "right") end = Math.max(s0 + 0.05, Math.min(1, e0 + dx));
				else {
					const w = e0 - s0;
					start = Math.max(0, Math.min(1 - w, s0 + dx));
					end = start + w;
				}
				pendingNav = { start, end };
				if (frame === 0) frame = requestAnimationFrame(commitFrame);
			};
			const up = () => {
				if (frame !== 0) {
					cancelAnimationFrame(frame);
					frame = 0;
				}
				if (pendingNav) setNav(pendingNav);
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
		},
		[nav],
	);

	// Plain wheel and two-finger trackpad swipes pan the visible time window.
	// Trackpads report horizontal travel on deltaX, while a mouse wheel reports
	// vertical travel on deltaY, so use whichever axis dominates. Ctrl/Cmd+wheel
	// remains zoom around the cursor's timeline position.
	// Attached as a native (non-passive) listener rather than React's onWheel:
	// React marks wheel handlers passive by default, so e.preventDefault()
	// there silently no-ops and the browser/OS still intercepts Ctrl+wheel as
	// a page-zoom gesture.
	useEffect(() => {
		const el = tracksRef.current;
		if (!el) return;
		// Media shows no zoom window, so leave the wheel alone there: a zoom with
		// no control to undo it and no ruler reading to explain it is a trap.
		if (!showLanes) return;
		const onWheelNative = (e: WheelEvent) => {
			const r = el.getBoundingClientRect();
			if (r.width <= 0) return;
			const rawDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
			if (rawDelta === 0) return;
			const wheelDelta =
				rawDelta *
				(e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === 2 ? r.width : 1);

			if (e.ctrlKey || e.metaKey) {
				e.preventDefault();
				const viewportPct = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
				setNav((prev) => {
					const width = prev.end - prev.start;
					const cursorFrac = prev.start + viewportPct * width;
					const zoomFactor = wheelDelta > 0 ? 1.12 : 1 / 1.12;
					const nextWidth = Math.min(1, Math.max(0.02, width * zoomFactor));
					const start = Math.max(0, Math.min(1 - nextWidth, cursorFrac - viewportPct * nextWidth));
					return { start, end: start + nextWidth };
				});
				return;
			}

			// Allow native vertical scrolling when the timeline is not horizontally zoomed
			// and lanes overflow vertically, so wheel navigation reaches stacked tracks.
			const isVerticalGesture = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
			const isZoomedHorizontally = navStateRef.current.end - navStateRef.current.start < 1;
			if (isVerticalGesture && !isZoomedHorizontally && el.scrollHeight > el.clientHeight) {
				return;
			}

			e.preventDefault();
			setNav((prev) => {
				const width = prev.end - prev.start;
				if (width >= 1) return prev;
				const delta = (wheelDelta / r.width) * width;
				const start = Math.max(0, Math.min(1 - width, prev.start + delta));
				if (start === prev.start) return prev;
				return { start, end: start + width };
			});
		};
		el.addEventListener("wheel", onWheelNative, { passive: false });
		return () => el.removeEventListener("wheel", onWheelNative);
	}, [showLanes]);

	// Track the tracks' content width for the ruler. .tlTracks and .tlRulerRow
	// carry the same horizontal padding and the tracks' scrollbar is hidden, so
	// this content box is exactly one unzoomed canvas wide.
	useEffect(() => {
		const el = tracksRef.current;
		if (!el) return;
		setViewportWidthPx(el.clientWidth);
		const ro = new ResizeObserver((entries) => {
			for (const entry of entries) setViewportWidthPx(entry.contentRect.width);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	// zoom/pan: the tracks canvas is widened by 1/(navEnd-navStart) and shifted.
	// The width % resolves against the CONTAINER, the translate % against the
	// canvas's own (already widened) box — so scrolling to nav.start is a flat
	// -nav.start of the canvas. Scaling it by 1/navSpan as well double-counted
	// the zoom and threw the whole timeline off-screen at any nav.start > 0.
	const canvasStyle = {
		width: `${(100 / navSpan).toFixed(3)}%`,
		transform: `translateX(${(-nav.start * 100).toFixed(3)}%)`,
	} as const;

	// Drag a clip left/right to reorder it relative to its neighbours. Pointer-
	// driven (like the lane pills), not HTML5 DnD — that's reserved for dropping
	// a *new* asset in from the media panel. A short move threshold keeps a
	// plain click as "select" and a stationary press as "double-click to edit".
	// On drop we hand the target index to tl.moveClip, which delegates to the
	// same document/timeline.ts#moveClip the agent's "moveClip" tool uses.
	// (That tool takes a neighbour's id rather than this index — the index is
	// relative to the array with the moved clip already removed, see below.)
	const startClipDrag = useCallback(
		(e: ReactPointerEvent, clip: AxcutClip) => {
			if (e.button !== 0) return;
			if (splitMode) {
				e.preventDefault();
				e.stopPropagation();
				return;
			}
			// Let the delete button (and any future in-clip control) handle its
			// own pointer events instead of starting a drag.
			if ((e.target as HTMLElement).closest("[data-no-clip-drag]")) return;
			if (clips.length < 2) return;
			const container = clipsRef.current;
			const clipEl = (e.currentTarget as HTMLElement) ?? null;
			if (!container || !clipEl) return;
			const startX = e.clientX;
			const from = clips.findIndex((c) => c.id === clip.id);
			if (from < 0) return;
			didClipDragRef.current = false;
			let dragging = false;
			// Width + gap the dragged clip displaces its neighbours by — measured
			// once at drag start (only its position changes during the drag, not
			// its size).
			const shiftAmount = clipEl.getBoundingClientRect().width + CLIP_GUTTER_PX;

			// Boundaries are captured once, before any transform is applied —
			// re-querying live rects mid-drag would pick up the dragged clip's own
			// translated (pointer-following) position and corrupt the math, since
			// its rect no longer reflects its untouched slot.
			// Virtualised off-screen clips have no DOM rect. Reconstruct every slot
			// from the timeline coordinate frame instead: cards are absolutely
			// positioned from their start/end percentages, so this is the exact same
			// geometry without forcing hundreds of hidden elements to stay mounted.
			const canvasRect = canvasRef.current?.getBoundingClientRect();
			if (!canvasRect || canvasRect.width <= 0) return;
			const originalRects = clips.map((item) => {
				const left = canvasRect.left + (item.timelineStartSec / total) * canvasRect.width;
				const naturalWidth =
					((item.timelineEndSec - item.timelineStartSec) / total) * canvasRect.width -
					CLIP_GUTTER_PX;
				return { left, right: left + Math.max(1, naturalWidth) };
			});
			const boundaries =
				originalRects.length === 0
					? [0]
					: [
							originalRects[0].left,
							...originalRects.slice(1).map((r, i) => (originalRects[i].right + r.left) / 2),
							originalRects[originalRects.length - 1].right,
						];
			// Nearest clip boundary to `clientX`, as an insertion index into the
			// *full* clip array (0..n).
			const computeInsertFull = (clientX: number) => {
				let bi = 0;
				let bd = Number.POSITIVE_INFINITY;
				for (let i = 0; i < boundaries.length; i++) {
					const d = Math.abs(boundaries[i] - clientX);
					if (d < bd) {
						bd = d;
						bi = i;
					}
				}
				return bi;
			};
			// insertFull indexes the full array; moveClip (and our own preview
			// math) target the array with the dragged clip already removed, so
			// shift down by one when the drop point is to the right of its origin.
			const computeTarget = (clientX: number) => {
				const insertFull = computeInsertFull(clientX);
				return insertFull > from ? insertFull - 1 : insertFull;
			};

			let frame = 0;
			let pendingDrag: {
				id: string;
				from: number;
				target: number;
				pointerDeltaX: number;
				shiftPx: number;
			} | null = null;
			const commitFrame = () => {
				frame = 0;
				if (pendingDrag) setClipDrag(pendingDrag);
			};
			const move = (ev: PointerEvent) => {
				if (!dragging && Math.abs(ev.clientX - startX) < 4) return;
				dragging = true;
				didClipDragRef.current = true;
				const target = computeTarget(ev.clientX);
				pendingDrag = {
					id: clip.id,
					from,
					target,
					pointerDeltaX: ev.clientX - startX,
					shiftPx: shiftAmount,
				};
				if (frame === 0) frame = requestAnimationFrame(commitFrame);
			};
			const up = async (ev: PointerEvent) => {
				if (frame !== 0) {
					cancelAnimationFrame(frame);
					frame = 0;
				}
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				if (dragging) {
					const target = computeTarget(ev.clientX);
					setClipDrag({
						id: clip.id,
						from,
						target,
						pointerDeltaX: ev.clientX - startX,
						shiftPx: shiftAmount,
					});
					// Keep the slid-open preview on screen through the async save so
					// there's no one-frame snap-back to the original order before the
					// store's new order lands.
					if (target !== from) await tl.moveClip(clip.id, target);
				}
				setClipDrag(null);
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
		},
		[clips, tl, splitMode, total],
	);
	const handleClipClick = useCallback(
		(event: ReactMouseEvent, clip: AxcutClip) => {
			event.stopPropagation();
			if (splitMode) {
				const pointerTimeSec = timelineTimeAtClientX(event.clientX);
				if (pointerTimeSec === null) return;
				let resolvedTimeSec = pointerTimeSec;
				if (snapEnabled && !event.altKey && pxPerSec > 0) {
					const targets = collectSnapTargets({
						totalSec: total,
						clips,
						pills: allEffectPills,
						playheadSec: useProjectStore.getState().currentTimeSec,
						includePlayhead: true,
					});
					resolvedTimeSec = snapPoint(pointerTimeSec, targets, PILL_SNAP_PX / pxPerSec).value;
				}
				const cutTimeSec = Math.min(
					clip.timelineEndSec - SPLIT_EDGE_GUARD_SEC,
					Math.max(clip.timelineStartSec + SPLIT_EDGE_GUARD_SEC, resolvedTimeSec),
				);
				void tl.splitClip(clip.id, cutTimeSec);
				return;
			}
			if (didClipDragRef.current) {
				didClipDragRef.current = false;
				return;
			}
			tl.selectClip(clip.id, {
				additive: event.metaKey || event.ctrlKey,
				range: event.shiftKey,
			});
		},
		[allEffectPills, clips, pxPerSec, snapEnabled, splitMode, timelineTimeAtClientX, tl, total],
	);
	const handleClipDoubleClick = useCallback(
		(event: ReactMouseEvent, clip: AxcutClip) => {
			event.stopPropagation();
			if (!splitMode) onEditClip(clip);
		},
		[splitMode, onEditClip],
	);
	const handleClipContextMenu = useCallback((event: ReactMouseEvent, clip: AxcutClip) => {
		event.preventDefault();
		event.stopPropagation();
		const menuWidth = 190;
		const menuHeight = 88;
		const x = Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
		const y = Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
		setClipContextMenu({ clip, x, y });
	}, []);
	useEffect(() => {
		if (!clipContextMenu) return;
		const close = () => setClipContextMenu(null);
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") close();
		};
		window.addEventListener("pointerdown", close);
		window.addEventListener("scroll", close, true);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("pointerdown", close);
			window.removeEventListener("scroll", close, true);
			window.removeEventListener("keydown", onKey);
		};
	}, [clipContextMenu]);
	const computeAssetDropSlot = useCallback(
		(clientX: number): { index: number; leftPct: number } => {
			if (clips.length === 0) return { index: 0, leftPct: 0 };
			const hoverSec = timelineTimeAtClientX(clientX);
			if (hoverSec === null) return { index: clips.length, leftPct: 100 };
			let index = 0;
			for (const c of clips) {
				const midSec = (c.timelineStartSec + c.timelineEndSec) / 2;
				if (hoverSec >= midSec) index += 1;
			}
			const boundarySec = index === 0 ? 0 : clips[index - 1].timelineEndSec;
			return {
				index,
				leftPct: Math.min(100, Math.max(0, (boundarySec / total) * 100)),
			};
		},
		[clips, timelineTimeAtClientX, total],
	);
	const handleRemoveClip = useCallback(
		(clipId: string) => {
			void tl.removeClip(clipId);
		},
		[tl],
	);

	// Auto-enhance option 1 — the deterministic cursor-telemetry auto-zoom
	// (ported from main; NOT AI). Reads the recorded cursor movement and drops
	// zoom-ins on the dwell moments.
	//
	// Telemetry belongs to a RECORDING, not to a clip: it is fetched per asset and read in
	// that asset's source time. Projecting it onto the ruler is `buildAutoZoomSuggestionsForClips`'
	// job — every clip drawing on the asset gets its own zooms, including the second clip over
	// a recording already used once. Feeding the raw source-time spans to `addZoomsBulk` (which
	// reads RAW TIMELINE ms) is what confined every suggestion to the first clip's stretch of
	// ruler. Each asset with clips is asked, not just the first: a second recording on the
	// timeline was previously never consulted at all.
	const runAutoZooms = useCallback(async () => {
		setAutoEnhanceOpen(false);
		const sources = videoSources.filter((source) => clips.some((c) => c.assetId === source.id));
		if (sources.length === 0) {
			toast.error(t("toolbar.importRecordingFirst"));
			return;
		}
		setAutoBusy(true);
		try {
			// Read once, up front: every clip reserves against the zooms the document
			// ALREADY holds, and two clips can never contest the same stretch of ruler, so
			// nothing here depends on the order the assets are visited — which is what lets
			// their telemetry be fetched concurrently rather than one IPC round trip after
			// another. `Promise.all` preserves input order, so the suggestions come out in
			// the same sequence a loop would have produced.
			const existingRegions = tl.zoomRegions.map((z) => ({ startMs: z.startMs, endMs: z.endMs }));
			const perSource = await Promise.all(
				sources.map(async (source) => {
					const telemetry =
						(await nativeBridgeClient.cursor.getTelemetry(fromFileUrl(source.src))) ?? [];
					return buildAutoZoomSuggestionsForClips({
						cursorTelemetry: telemetry,
						assetId: source.id,
						clips,
						existingRegions,
						defaultDurationMs: 2000,
					});
				}),
			);
			const suggestions: AutoZoomSuggestion[] = perSource.flat();
			if (suggestions.length === 0) {
				toast.info(t("toolbar.noAutoZoomMoments"), {
					description: t("toolbar.noAutoZoomMomentsDescription"),
				});
				return;
			}
			const added = await tl.addZoomsBulk(suggestions);
			toast.success(
				t(added === 1 ? "toolbar.addedAutoZoom" : "toolbar.addedAutoZoomPlural", { count: added }),
			);
		} catch (err) {
			toast.error(t("toolbar.autoZoomFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setAutoBusy(false);
		}
	}, [videoSources, clips, tl, t]);

	// Auto-enhance option 2 — hand a generic prompt to the AI agent (smart
	// zooms + cuts) via the chat prompt-bus. The chat panel owns the outcome
	// toast: submitting is not the same as being accepted (no usable provider
	// bounces the prompt), and only the consumer knows which happened.
	const runAiEnhance = useCallback(() => {
		setAutoEnhanceOpen(false);
		useChatPromptBus.getState().submit(AI_ENHANCE_PROMPT);
	}, []);

	const selectedClipIds = useMemo(() => {
		const ids = new Set<string>(tl.clipMultiSelection ?? []);
		if (tl.clipSelection) ids.add(tl.clipSelection);
		return ids;
	}, [tl.clipMultiSelection, tl.clipSelection]);
	const totalSelectedCount = selectedClipIds.size + tl.multiSelection.length;
	const selectedPillIds = useMemo(() => {
		const ids = new Set<string>();
		if (tl.selection) ids.add(tl.selection.id);
		for (const selected of tl.multiSelection) ids.add(selected.id);
		return ids;
	}, [tl.selection, tl.multiSelection]);
	const isPillSelected = (pill: LanePill) => pill.sourceIds.some((id) => selectedPillIds.has(id));
	// Optimistic preview: during a clip-reorder drag, slide each region pill by
	// the same amount as the clip it sits on — mirroring the clip transforms so
	// zoom/speed/annotation/trim pills travel with their content in real time,
	// then land exactly where the reprojection (document/timeline.ts#moveClip)
	// puts them on drop. Returns px shift + whether it should track immediately
	// (the region on the dragged clip follows the pointer with no easing).
	const regionPreviewShift = (startSec: number): { px: number; immediate: boolean } => {
		if (!clipDrag) return { px: 0, immediate: false };
		const idx = clips.findIndex(
			(c) => startSec >= c.timelineStartSec && startSec < c.timelineEndSec,
		);
		if (idx < 0) return { px: 0, immediate: false };
		const { from, target, pointerDeltaX, shiftPx } = clipDrag;
		if (idx === from) return { px: pointerDeltaX, immediate: true };
		if (target > from && idx > from && idx <= target) return { px: -shiftPx, immediate: false };
		if (target < from && idx >= target && idx < from) return { px: shiftPx, immediate: false };
		return { px: 0, immediate: false };
	};

	// One rendered pill box — either the whole region (normal case) or one
	// fragment of a region being eagerly split-previewed across a clip-drag
	// junction (see renderPills below). Fragments are inert previews (no
	// handles/selection/content beyond the leading one) with the touching inner
	// edge de-styled so a split pill still reads as one continuous shape.
	const renderOnePill = (seg: {
		pill: LanePill;
		key: string;
		segStart: number;
		segEnd: number;
		shiftPx: number;
		immediate: boolean;
		showContent: boolean;
		interactive: boolean;
		suppressLeftSeam: boolean;
		suppressRightSeam: boolean;
	}) => {
		const { pill: p } = seg;
		const durSec = seg.segEnd - seg.segStart;
		return (
			<TimelinePillSegment
				key={seg.key}
				pill={p}
				segStartPct={pctOf(seg.segStart)}
				segWidthPct={pctOf(durSec)}
				durationSec={durSec}
				pxPerSec={pxPerSec}
				shiftPx={seg.shiftPx}
				immediate={seg.immediate}
				showContent={seg.showContent}
				interactive={seg.interactive}
				selected={seg.interactive && isPillSelected(p)}
				clipDragActive={clipDrag !== null}
				suppressLeftSeam={seg.suppressLeftSeam}
				suppressRightSeam={seg.suppressRightSeam}
				onStartDrag={startPillDrag}
			/>
		);
	};

	const renderPills = (
		pills: LanePill[],
		pillBySourceId: ReadonlyMap<string, LanePill>,
		emptyLabel: string,
	) => {
		const forcedIds = new Set(selectedPillIds);
		if (activePillDrag) forcedIds.add(activePillDrag.id);
		if (clipDrag) {
			const from = Math.min(clipDrag.from, clipDrag.target);
			const to = Math.max(clipDrag.from, clipDrag.target);
			const affectedStart = clips[from]?.timelineStartSec;
			const affectedEnd = clips[to]?.timelineEndSec;
			if (affectedStart !== undefined && affectedEnd !== undefined) {
				const affectedPills = visibleLanePills(
					pills,
					affectedStart,
					affectedEnd,
					new Set(),
					pillBySourceId,
				);
				for (const pill of affectedPills) {
					for (const id of pill.sourceIds) forcedIds.add(id);
				}
			}
		}
		const visiblePills = visibleLanePills(
			pills,
			waveformWindow.startSec,
			waveformWindow.endSec,
			forcedIds,
			pillBySourceId,
		).map((pill) =>
			activePillDrag && pill.sourceIds.includes(activePillDrag.id)
				? { ...pill, start: activePillDrag.start, end: activePillDrag.end }
				: pill,
		);
		return (
			<>
				{pills.length === 0 ? (
					// The lane is as wide as the ZOOMED canvas, so centring the hint on it
					// would slide it off-screen as soon as the timeline is zoomed in. Span
					// the visible window instead, and the hint stays centred in view.
					<span
						className={styles.laneEmpty}
						style={{ left: `${nav.start * 100}%`, width: `${navSpan * 100}%` }}
					>
						{emptyLabel}
					</span>
				) : null}
				{visiblePills.flatMap((p) => {
					// Eager split preview: the instant a clip is grabbed, a pill that
					// straddles the dragged clip's junction shows the same per-clip
					// split it would resolve to on drop (via moveClip's reprojection),
					// instead of moving as one block glued to whichever clip owns its
					// start. Only fork into fragments when they'd actually move
					// differently — a pill unaffected by this drag stays one DOM node.
					if (clipDrag) {
						const frags = ventilateSpanAcrossClips(p.start, p.end, clips);
						if (frags.length >= 2) {
							const shifts = frags.map((f) => {
								const c = clipById.get(f.clipId);
								return c
									? regionPreviewShift(c.timelineStartSec + f.localStartSec)
									: { px: 0, immediate: false };
							});
							const first = shifts[0];
							const differ = shifts.some(
								(s) => s.px !== first.px || s.immediate !== first.immediate,
							);
							if (differ) {
								return frags.flatMap((f, i) => {
									const c = clipById.get(f.clipId);
									if (!c) return [];
									return [
										renderOnePill({
											pill: p,
											key: `${p.id}__f${i}`,
											segStart: c.timelineStartSec + f.localStartSec,
											segEnd: c.timelineStartSec + f.localEndSec,
											shiftPx: shifts[i].px,
											immediate: shifts[i].immediate,
											showContent: i === 0,
											interactive: false,
											suppressLeftSeam: i > 0,
											suppressRightSeam: i < frags.length - 1,
										}),
									];
								});
							}
						}
					}
					const shift = regionPreviewShift(p.start);
					return [
						renderOnePill({
							pill: p,
							key: p.id,
							segStart: p.start,
							segEnd: p.end,
							shiftPx: shift.px,
							immediate: shift.immediate,
							showContent: true,
							interactive: true,
							suppressLeftSeam: false,
							suppressRightSeam: false,
						}),
					];
				})}
			</>
		);
	};

	return (
		<div className={styles.tl}>
			<div className={styles.tlToolbar}>
				{showLanes ? (
					<div className={styles.tlTools} role="toolbar" aria-label={t("toolbar.timelineTools")}>
						{TRANSCRIPTION_FEATURE_ENABLED ? (
							<div className={styles.markerTools}>
								<button
									type="button"
									data-testid="timeline-transcribe-btn"
									disabled={
										clips.length === 0 ||
										transcriptGate.state === "pending" ||
										(transcriptGate.state === "blocked" && transcriptGate.reason === "no-audio")
									}
									data-hint={
										clips.length > 0 &&
										transcriptGate.state === "blocked" &&
										transcriptGate.reason !== "no-audio"
									}
									title={
										transcriptGate.state === "pending"
											? t("toolbar.transcribingClip")
											: transcriptGate.state === "ready"
												? t("toolbar.retranscribeTimeline")
												: transcriptGate.reason === "no-audio"
													? t("toolbar.smartCutsNoAudio")
													: t("toolbar.transcribeTimeline")
									}
									aria-label={
										transcriptGate.state === "pending"
											? t("toolbar.transcribingClip")
											: transcriptGate.state === "ready"
												? t("toolbar.retranscribeTimeline")
												: t("toolbar.transcribeTimeline")
									}
									onClick={() => {
										if (transcriptGate.state === "pending") return;
										if (transcriptGate.state === "ready") {
											const selectedAssets = Array.from(
												new Set(
													clips.filter((c) => selectedClipIds.has(c.id)).map((c) => c.assetId),
												),
											);
											const targetAssetIds =
												selectedAssets.length > 0
													? selectedAssets
													: Array.from(new Set(clips.map((c) => c.assetId)));
											for (const assetId of targetAssetIds) {
												void requestAssetTranscription(assetId);
											}
											return;
										}
										void requestTimelineTranscripts();
									}}
								>
									{transcriptGate.state === "pending" ? (
										<Loader2 size={14} className="animate-spin" />
									) : (
										<Captions size={14} />
									)}
									{transcriptGate.state === "pending"
										? t("toolbar.transcribingClip")
										: transcriptGate.state !== "ready"
											? t("toolbar.transcribeTimeline")
											: null}
								</button>
							</div>
						) : null}
						<SmartMarkerTools ready={!smartCutsBlocked} onOpenSettings={onOpenSettings} />
						<Popover open={autoEnhanceOpen} onOpenChange={setAutoEnhanceOpen}>
							<PopoverTrigger asChild>
								<button
									type="button"
									className={styles.tlToolBtn}
									title={t("toolbar.autoEnhance")}
									aria-label={t("toolbar.autoEnhance")}
									disabled={autoBusy}
								>
									{autoBusy ? <Loader2 className="animate-spin" size={15} /> : <Wand2 size={15} />}
								</button>
							</PopoverTrigger>
							<PopoverContent
								align="start"
								sideOffset={6}
								animated={false}
								className="w-auto border-0 bg-transparent p-0 shadow-none"
							>
								<div
									className={styles.recMenu}
									style={{ position: "relative", bottom: "auto", width: 244 }}
								>
									<button
										type="button"
										className={styles.recMenuRow}
										onClick={() => void runAutoZooms()}
									>
										<ZoomIn size={15} style={{ flexShrink: 0 }} />
										<span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
											<span style={{ fontWeight: 600 }}>{t("toolbar.automaticZooms")}</span>
											<span style={{ fontSize: 11, color: "var(--muted)" }}>
												{t("toolbar.automaticZoomsHint")}
											</span>
										</span>
									</button>
									{TRANSCRIPTION_FEATURE_ENABLED ? (
										<button
											type="button"
											className={styles.recMenuRow}
											onClick={runAiEnhance}
											disabled={smartCutsBlocked}
											title={
												transcriptGate.reason === "failed" ? transcriptGate.message : undefined
											}
											style={
												smartCutsBlocked ? { opacity: 0.55, cursor: "not-allowed" } : undefined
											}
										>
											{transcriptGate.state === "pending" ? (
												<Loader2 size={15} className="animate-spin" style={{ flexShrink: 0 }} />
											) : (
												<Sparkles size={15} style={{ flexShrink: 0 }} />
											)}
											<span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
												<span style={{ fontWeight: 600 }}>{t("toolbar.smartZoomsAndCuts")}</span>
												<span style={{ fontSize: 11, color: "var(--muted)" }}>{smartCutsHint}</span>
											</span>
										</button>
									) : null}
								</div>
							</PopoverContent>
						</Popover>
						<span className={styles.tlToolSep} aria-hidden />
						<button
							type="button"
							className={styles.tlToolBtn}
							aria-pressed={splitMode}
							title={t("toolbar.splitClip")}
							aria-label={t("toolbar.splitClip")}
							onClick={() => {
								setSplitMode((active) => !active);
							}}
						>
							<Scissors size={15} />
						</button>
						<Popover>
							<PopoverTrigger asChild>
								<button
									type="button"
									className={styles.tlToolBtn}
									data-testid="timeline-view-options-trigger"
									title={t("toolbar.timelineTools")}
									aria-label={t("toolbar.timelineTools")}
								>
									<SlidersHorizontal size={15} />
								</button>
							</PopoverTrigger>
							<PopoverContent
								align="start"
								sideOffset={6}
								animated={false}
								className="w-auto border-0 bg-transparent p-0 shadow-none"
							>
								<div
									className={styles.recMenu}
									style={{ position: "relative", bottom: "auto", width: 224 }}
								>
									{isCameraOnly ? null : (
										<button
											type="button"
											className={styles.recMenuRow}
											aria-pressed={autoFocusAll}
											onClick={() => {
												const state = useProjectStore.getState();
												const document = state.document;
												if (!document) return;
												const next = patchEditorSettings(document, { autoFocusAll: !autoFocusAll });
												state.setDocument(next);
												void state.saveDocument(next);
											}}
										>
											<Crosshair
												size={14}
												style={{ flexShrink: 0, color: autoFocusAll ? "var(--accent)" : undefined }}
											/>
											<span style={{ flex: 1 }}>
												{t(autoFocusAll ? "buttons.autoFocusAllOn" : "buttons.autoFocusAllOff")}
											</span>
										</button>
									)}
									<button
										type="button"
										className={styles.recMenuRow}
										data-testid="timeline-snap-toggle"
										aria-pressed={snapEnabled}
										onClick={toggleSnapEnabled}
									>
										<Magnet
											size={14}
											style={{ flexShrink: 0, color: snapEnabled ? "var(--accent)" : undefined }}
										/>
										<span style={{ flex: 1 }}>
											{t(snapEnabled ? "toolbar.snapOn" : "toolbar.snapOff")}
										</span>
									</button>
									<button
										type="button"
										className={styles.recMenuRow}
										data-testid="timeline-effect-layout-toggle"
										aria-pressed={effectLaneLayout === "stacked"}
										onClick={toggleEffectLaneLayout}
									>
										<Layers
											size={14}
											style={{
												flexShrink: 0,
												color: effectLaneLayout === "stacked" ? "var(--accent)" : undefined,
											}}
										/>
										<span style={{ flex: 1 }}>
											{t(
												effectLaneLayout === "stacked"
													? "toolbar.separateEffectLanes"
													: "toolbar.stackEffectLanes",
											)}
										</span>
									</button>
								</div>
							</PopoverContent>
						</Popover>
					</div>
				) : (
					// Media is an ARRANGING surface: add, remove, reorder. Nothing here
					// plays or edits, so the transport, the zoom nav and
					// the playhead are absent rather than inert — this caption is the whole
					// header, and it centres because it is alone in the row.
					<div
						style={{
							display: "flex",
							flexDirection: "column",
							gap: 2,
							margin: "0 auto",
							textAlign: "center",
						}}
					>
						<span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--fg-2)" }}>
							{t("toolbar.arrangeClips")}
						</span>
						<span style={{ fontSize: 11.5, color: "var(--meta)" }}>
							{t("toolbar.arrangeClipsHint")}
						</span>
					</div>
				)}
				{showLanes ? (
					<TransportBar
						playing={playing}
						overrideTimeSec={scrubbingTimeSec}
						clips={clips}
						onTogglePlay={onTogglePlay}
						onPrevClip={onPrevClip}
						onNextClip={onNextClip}
						onSeek={setCurrentTime}
					/>
				) : null}
				{showLanes && totalSelectedCount > 1 ? (
					<div className={styles.tlSelectionBar} data-testid="timeline-selection-bar">
						<span>{t("toolbar.selectedCount", { count: totalSelectedCount })}</span>
						<button
							type="button"
							className={styles.tlSelectionDeleteBtn}
							data-testid="timeline-delete-selected"
							title={t("toolbar.deleteSelected")}
							aria-label={t("toolbar.deleteSelected")}
							onClick={() => void tl.deleteSelection()}
						>
							<Trash2 size={11} />
							<span>{t("toolbar.deleteSelected")}</span>
						</button>
						<button
							type="button"
							className={styles.tlSelectionClearBtn}
							data-testid="timeline-clear-selected"
							title={t("toolbar.clearSelection")}
							aria-label={t("toolbar.clearSelection")}
							onClick={() => tl.clearSelection()}
						>
							<X size={11} />
						</button>
					</div>
				) : null}
				{showLanes && (effectLaneLayout === "stacked" || !showTiltLane || !showMosaicLane) ? (
					<div className={styles.tlLaneDock} data-testid="timeline-lane-dock">
						{effectLaneLayout === "stacked" ? (
							<Popover>
								<PopoverTrigger asChild>
									<button
										type="button"
										className={`${styles.tlLaneChip}${
											mosaicDropOver ? ` ${styles.tlLaneChipDropActive}` : ""
										}`}
										data-testid="timeline-quick-add-trigger"
										onDragOver={handleMosaicDragOver}
										onDragLeave={handleMosaicDragLeave}
										onDrop={(event) => handleMosaicDrop(event, true)}
									>
										<Plus size={11} />
										<span>{t("labels.effects")}</span>
									</button>
								</PopoverTrigger>
								<PopoverContent
									align="end"
									sideOffset={6}
									animated={false}
									className="w-auto border-0 bg-transparent p-0 shadow-none"
								>
									<div
										className={styles.recMenu}
										style={{ position: "relative", bottom: "auto", width: 176 }}
									>
										<button
											type="button"
											className={styles.recMenuRow}
											data-testid="timeline-quick-add-zoom"
											onClick={() =>
												void tl.addZoom(CLICK_ZOOM_DURATION_SEC, clampedPlayheadStartSec())
											}
										>
											<ZoomIn size={13} style={{ flexShrink: 0 }} />
											<span>{t("labels.zoom")}</span>
										</button>
										<button
											type="button"
											className={styles.recMenuRow}
											data-testid="timeline-quick-add-tilt3d"
											onClick={() =>
												void tl.addTilt3D(CLICK_ZOOM_DURATION_SEC, clampedPlayheadStartSec())
											}
										>
											<Box size={13} style={{ flexShrink: 0 }} />
											<span>{t("labels.tilt3D")}</span>
										</button>
										<button
											type="button"
											className={styles.recMenuRow}
											data-testid="timeline-quick-add-mosaic"
											onClick={() =>
												void tl.addMosaic(CLICK_ZOOM_DURATION_SEC, clampedPlayheadStartSec())
											}
										>
											<Grid3x3 size={13} style={{ flexShrink: 0 }} />
											<span>{t("labels.mosaicPixelate")}</span>
										</button>
									</div>
								</PopoverContent>
							</Popover>
						) : (
							<>
								{!showTiltLane ? (
									<button
										type="button"
										className={`${styles.tlLaneChip} ${styles.tlLaneChipTilt}`}
										data-testid="timeline-expand-tilt3d-lane"
										onClick={() => setExpandedSeparatedLanes((prev) => ({ ...prev, tilt3d: true }))}
									>
										<Plus size={11} />
										<Box size={11} />
										<span>{t("labels.tilt3D")}</span>
									</button>
								) : null}
								{!showMosaicLane ? (
									<button
										type="button"
										className={`${styles.tlLaneChip} ${styles.tlLaneChipMosaic}${
											mosaicDropOver ? ` ${styles.tlLaneChipDropActive}` : ""
										}`}
										data-testid="timeline-expand-mosaic-lane"
										onDragOver={handleMosaicDragOver}
										onDragLeave={handleMosaicDragLeave}
										onDrop={(event) => {
											setExpandedSeparatedLanes((prev) => ({ ...prev, mosaic: true }));
											handleMosaicDrop(event, true);
										}}
										onClick={() => setExpandedSeparatedLanes((prev) => ({ ...prev, mosaic: true }))}
									>
										<Plus size={11} />
										<Grid3x3 size={11} />
										<span>{t("labels.mosaicPixelate")}</span>
									</button>
								) : null}
							</>
						)}
					</div>
				) : null}
			</div>

			{/* Ruler + tracks share one relative wrapper so a single playhead overlay
			    (below) can span both — one continuous line whose head aligns with the
			    clips regardless of the tracks' scrollbar (scrollbar-gutter keeps all
			    three canvases the same width). */}
			<div
				className={styles.tlBody}
				onPointerEnter={(event) => updatePointerGuide(event.clientX, event.altKey)}
				onPointerMove={(event) => updatePointerGuide(event.clientX, event.altKey)}
				onPointerLeave={clearPointerGuide}
			>
				{/* Fixed ruler header: the ruler ticks stay pinned right below the toolbar
			    so they don't scroll off when the panel is short — only the lanes/clips
			    below scroll. Shares the tracks' zoom/pan transform so ticks line up. */}
				<div className={styles.tlRulerRow} onPointerDown={startScrub}>
					<div className={styles.tlCanvas} style={canvasStyle}>
						<div className={styles.tlRuler}>
							{rulerTicks.ticks.map((tick) => (
								<div
									key={tick.sec}
									className={`${styles.tlTick}${tick.major ? ` ${styles.tlTickMajor}` : ""}`}
									style={{ left: `${pctOf(tick.sec)}%` }}
								>
									{tick.major ? (
										<span className={styles.tlTickLabel}>{fmtTick(tick.sec, rulerTicks.step)}</span>
									) : null}
								</div>
							))}
						</div>
					</div>
				</div>

				<div ref={tracksRef} className={styles.tlTracks} onPointerDown={startTracksPointer}>
					<div ref={canvasRef} className={styles.tlCanvas} style={canvasStyle}>
						{snapPct !== null ? (
							<div aria-hidden className={styles.tlSnapGuide} style={{ left: `${snapPct}%` }} />
						) : null}
						<div
							ref={clipsRef}
							className={`${styles.tlClips}${
								assetDropSlot && clips.length === 0 ? ` ${styles.tlClipsDrag}` : ""
							}${splitMode ? ` ${styles.tlClipsSplit}` : ""}`}
							onDragOver={(e) => {
								if (e.dataTransfer.types.length > 0 && !e.dataTransfer.types.includes(ASSET_MIME)) {
									return;
								}
								e.preventDefault();
								e.dataTransfer.dropEffect = "copy";
								const slot = computeAssetDropSlot(e.clientX);
								setAssetDropSlot((prev) =>
									prev && prev.index === slot.index && Math.abs(prev.leftPct - slot.leftPct) < 0.01
										? prev
										: slot,
								);
							}}
							onDragLeave={(e) => {
								if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
								setAssetDropSlot(null);
							}}
							onDrop={(e) => {
								const id = e.dataTransfer.getData(ASSET_MIME);
								if (!id) return;
								e.preventDefault();
								const slot = computeAssetDropSlot(e.clientX);
								setAssetDropSlot(null);
								if (onDropAsset) onDropAsset(id, slot.index);
							}}
						>
							{visibleClips.map(({ clip: c, index: i }) => {
								const dur = c.timelineEndSec - c.timelineStartSec;
								const asset = assetById.get(c.assetId);
								const clipVideoUrl = videoUrlByAssetId.get(c.assetId);
								const renderedWidthPx = Math.max(0, dur * pxPerSec - CLIP_GUTTER_PX);
								const shouldRenderWaveform =
									renderedWidthPx >= MIN_WAVEFORM_WIDTH_PX &&
									c.timelineEndSec >= waveformWindow.startSec &&
									c.timelineStartSec <= waveformWindow.endSec;
								const selected = selectedClipIds.has(c.id);
								const dragging = clipDrag?.id === c.id;
								// Siblings between the dragged clip's origin and its live
								// target slide sideways (via the base .tlClip transition) to
								// open a gap at the drop point; the dragged clip itself
								// follows the pointer directly (see .tlClipDragging's
								// transition:none override).
								let clipTransform: string | undefined;
								if (dragging) {
									clipTransform = `translateX(${clipDrag.pointerDeltaX}px)`;
								} else if (clipDrag) {
									const { from, target, shiftPx } = clipDrag;
									if (target > from && i > from && i <= target)
										clipTransform = `translateX(${-shiftPx}px)`;
									else if (target < from && i >= target && i < from)
										clipTransform = `translateX(${shiftPx}px)`;
								}
								return (
									<TimelineClipCard
										key={c.id}
										clip={c}
										leftPct={pctOf(c.timelineStartSec)}
										widthPct={pctOf(dur)}
										label={asset?.label ?? c.assetId}
										videoUrl={clipVideoUrl}
										assetDurationSec={asset?.durationSec}
										renderedWidthPx={renderedWidthPx}
										renderWaveform={shouldRenderWaveform}
										selected={selected}
										dragging={dragging}
										transform={clipTransform}
										splitMode={splitMode}
										dragTitle={t("toolbar.dragToReorderHint")}
										editTitle={t("toolbar.editInOutPoints")}
										deleteTitle={t("toolbar.deleteClip")}
										onStartDrag={startClipDrag}
										onClick={handleClipClick}
										onDoubleClick={handleClipDoubleClick}
										onContextMenu={handleClipContextMenu}
										onEdit={onEditClip}
										onRemove={handleRemoveClip}
									/>
								);
							})}
							{showLanes && !clipDrag && !splitMode && (
								<SmartMarkerLayer
									total={total}
									pxPerSec={pxPerSec}
									viewport={waveformWindow}
									seek={setCurrentTime}
								/>
							)}
							{highlightedSpan && highlightedSpan.endSec > highlightedSpan.startSec ? (
								<div
									aria-hidden
									data-testid="timeline-highlighted-span"
									className={styles.tlHighlightedSpan}
									style={{
										left: `${pctOf(Math.max(0, highlightedSpan.startSec))}%`,
										width: `${pctOf(
											Math.max(
												0.05,
												Math.min(total, highlightedSpan.endSec) -
													Math.max(0, highlightedSpan.startSec),
											),
										)}%`,
									}}
								/>
							) : null}
							{assetDropSlot ? (
								clips.length === 0 ? (
									<div aria-hidden className={styles.tlDropHint}>
										{t("toolbar.dropToAdd")}
									</div>
								) : (
									<div
										aria-hidden
										data-testid="timeline-drop-indicator"
										className={styles.tlDropIndicator}
										style={{ left: `${assetDropSlot.leftPct}%` }}
									>
										<span className={styles.tlDropIndicatorTag}>
											{assetDropSlot.index === clips.length
												? t("toolbar.dropAtEnd")
												: t("toolbar.dropInsertHere")}
										</span>
									</div>
								)
							) : null}
						</div>
						{showLanes ? (
							effectLaneLayout === "stacked" ? (
								stackedEffectRows.map((row, rowIndex) => (
									<div
										key={`effect-row-${rowIndex}`}
										className={`${styles.tlLane}${
											rowIndex === 0 && mosaicDropOver ? ` ${styles.laneDropActive}` : ""
										}`}
										data-testid={`timeline-effect-lane-${rowIndex}`}
										onDragOver={handleMosaicDragOver}
										onDragLeave={handleMosaicDragLeave}
										onDrop={(event) => handleMosaicDrop(event)}
										onClick={(event) => {
											if (suppressNextLaneClickRef.current) return;
											if ((event.target as HTMLElement).closest(`.${styles.lanePill}`)) return;
											const clickedSec = timelineTimeAtClientX(event.clientX);
											if (clickedSec === null) return;
											// Keep the full second inside the timeline when clicking near its end.
											const startSec = Math.min(
												clickedSec,
												Math.max(0, total - CLICK_ZOOM_DURATION_SEC),
											);
											void tl.addZoom(CLICK_ZOOM_DURATION_SEC, startSec);
										}}
									>
										{renderPills(
											row.pills,
											row.pillBySourceId,
											!hasAnyEffects && rowIndex === 0 ? t("hints.clickEffects") : "",
										)}
									</div>
								))
							) : (
								<>
									<div
										className={styles.tlLane}
										data-testid="timeline-zoom-lane"
										onClick={(event) => {
											if (suppressNextLaneClickRef.current) return;
											if ((event.target as HTMLElement).closest(`.${styles.lanePill}`)) return;
											const clickedSec = timelineTimeAtClientX(event.clientX);
											if (clickedSec === null) return;
											// Keep the full second inside the timeline when clicking near its end.
											const startSec = Math.min(
												clickedSec,
												Math.max(0, total - CLICK_ZOOM_DURATION_SEC),
											);
											void tl.addZoom(CLICK_ZOOM_DURATION_SEC, startSec);
										}}
									>
										{renderPills(zoomPills, zoomPillBySourceId, t("hints.clickZoom"))}
									</div>
									{showTiltLane ? (
										<div
											className={styles.tlLane}
											data-testid="timeline-tilt3d-lane"
											onClick={(event) => {
												if (suppressNextLaneClickRef.current) return;
												if ((event.target as HTMLElement).closest(`.${styles.lanePill}`)) return;
												const clickedSec = timelineTimeAtClientX(event.clientX);
												if (clickedSec === null) return;
												const startSec = Math.min(
													clickedSec,
													Math.max(0, total - CLICK_ZOOM_DURATION_SEC),
												);
												void tl.addTilt3D(CLICK_ZOOM_DURATION_SEC, startSec);
											}}
										>
											{renderPills(tiltPills, tiltPillBySourceId, t("hints.clickTilt3D"))}
										</div>
									) : null}
									{showMosaicLane ? (
										<div
											className={`${styles.tlLane}${mosaicDropOver ? ` ${styles.laneDropActive}` : ""}`}
											data-testid="timeline-mosaic-lane"
											onDragOver={handleMosaicDragOver}
											onDragLeave={handleMosaicDragLeave}
											onDrop={(event) => handleMosaicDrop(event)}
											onClick={(event) => {
												if (suppressNextLaneClickRef.current) return;
												if ((event.target as HTMLElement).closest(`.${styles.lanePill}`)) return;
												const clickedSec = timelineTimeAtClientX(event.clientX);
												if (clickedSec === null) return;
												const startSec = Math.min(
													clickedSec,
													Math.max(0, total - CLICK_ZOOM_DURATION_SEC),
												);
												void tl.addMosaic(CLICK_ZOOM_DURATION_SEC, startSec);
											}}
										>
											{renderPills(mosaicPills, mosaicPillBySourceId, t("hints.clickMosaic"))}
										</div>
									) : null}
									{annotationPills.length > 0 ? (
										<div className={styles.tlLane} data-testid="timeline-annotation-lane">
											{renderPills(annotationPills, annotationPillBySourceId, "")}
										</div>
									) : null}
								</>
							)
						) : null}
					</div>
					{marqueeBox ? (
						<div
							aria-hidden
							data-testid="timeline-marquee-box"
							className={styles.tlMarqueeBox}
							style={{
								left: marqueeBox.left,
								top: marqueeBox.top,
								width: marqueeBox.width,
								height: marqueeBox.height,
							}}
						/>
					) : null}
				</div>

				{/* Single playhead overlay spanning the ruler + tracks: fixed vertically
			    (a cursor, so it doesn't scroll with the lanes) and sharing the exact
			    same zoom/pan transform + width as the canvases, so its line stays
			    continuous from the ruler down through the clips and its head aligns.
			    Edit only: there is no playback to follow on the Media surface. */}
				{showLanes ? (
					<PlayheadOverlay
						totalSec={total}
						overrideTimeSec={scrubbingTimeSec}
						canvasStyle={canvasStyle}
						onPointerDown={startScrub}
						playheadRef={playheadElRef}
					/>
				) : null}
				{showLanes ? (
					<div
						ref={bindPointerGuideLayer}
						className={`${styles.tlPlayheadLayer} ${
							splitMode ? styles.tlSplitGuideLayer : styles.tlHoverGuideLayer
						}`}
						aria-hidden
					>
						<div className={styles.tlCanvas} style={canvasStyle}>
							<div
								ref={pointerGuideElRef}
								className={`${styles.tlPlayhead} ${
									splitMode ? styles.tlSplitGuide : styles.tlHoverGuide
								}`}
								style={{ left: 0, willChange: "transform" }}
							>
								<span
									className={`${styles.tlPlayheadHead} ${
										splitMode ? styles.tlSplitGuideHead : styles.tlHoverGuideHead
									}`}
								/>
							</div>
						</div>
					</div>
				) : null}
			</div>

			{/* Zoom/pan window. Edit only: arranging clips needs the whole timeline
			    on screen at once, and there is nothing to zoom INTO without lanes. */}
			{showLanes ? (
				<div ref={navRef} className={styles.tlNav}>
					<div className={styles.tlNavTrack} />
					<div
						className={styles.tlNavWindow}
						style={{
							left: `${(nav.start * 100).toFixed(2)}%`,
							width: `${((nav.end - nav.start) * 100).toFixed(2)}%`,
						}}
						onPointerDown={(e) => startNavDrag("pan", e)}
					/>
					<div
						className={styles.tlNavHandle}
						style={{ left: `calc(${(nav.start * 100).toFixed(2)}% - 6px)` }}
						onPointerDown={(e) => startNavDrag("left", e)}
					>
						<span />
					</div>
					<div
						className={styles.tlNavHandle}
						style={{ left: `calc(${(nav.end * 100).toFixed(2)}% - 6px)` }}
						onPointerDown={(e) => startNavDrag("right", e)}
					>
						<span />
					</div>
				</div>
			) : null}
			{clipContextMenu
				? createPortal(
						(() => {
							const view = assetTranscriptions[clipContextMenu.clip.assetId];
							const isBusy = view?.status === "running" || view?.status === "queued";
							const isReady = view?.status === "ready";
							const batchClipIds =
								selectedClipIds.has(clipContextMenu.clip.id) && selectedClipIds.size > 1
									? Array.from(selectedClipIds)
									: [clipContextMenu.clip.id];
							return (
								<div
									role="menu"
									className={styles.clipContextMenu}
									style={{ left: clipContextMenu.x, top: clipContextMenu.y }}
									onPointerDown={(event) => event.stopPropagation()}
								>
									{TRANSCRIPTION_FEATURE_ENABLED ? (
										<button
											type="button"
											role="menuitem"
											disabled={isBusy}
											onClick={() => {
												const assetId = clipContextMenu.clip.assetId;
												setClipContextMenu(null);
												void requestAssetTranscription(assetId);
											}}
										>
											{isBusy ? (
												<Loader2 size={13} className="animate-spin" />
											) : (
												<Captions size={13} />
											)}
											<span>
												{isBusy
													? t("toolbar.transcribingClip")
													: isReady
														? t("toolbar.retranscribeClip")
														: t("toolbar.transcribeClip")}
											</span>
										</button>
									) : null}
									<button
										type="button"
										role="menuitem"
										onClick={() => {
											setClipContextMenu(null);
											if (batchClipIds.length > 1) {
												void tl.removeClips?.(batchClipIds);
											} else {
												void tl.removeClip(batchClipIds[0]);
											}
										}}
									>
										<Trash2 size={13} />
										<span>
											{batchClipIds.length > 1
												? `${t("toolbar.deleteSelected")} (${batchClipIds.length})`
												: t("toolbar.deleteClip")}
										</span>
									</button>
								</div>
							);
						})(),
						window.document.body,
					)
				: null}
		</div>
	);
}
