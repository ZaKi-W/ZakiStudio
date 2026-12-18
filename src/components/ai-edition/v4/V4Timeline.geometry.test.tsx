// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The regression under test is geometric, so the environment has to have a size:
// jsdom reports 0 for every box, which would leave `pxPerSec` at 0 (the
// "unmeasured" case) and hide exactly the thing being checked.
const VIEWPORT_PX = 900;
const TOTAL_SEC = 1800; // a 30-minute recording, as in the report

vi.mock("@/contexts/I18nContext", () => ({
	useScopedT: () => (key: string) => key,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import type { useTimeline } from "@/lib/ai-edition/store/useTimeline";
import { V4Timeline } from "./V4Timeline";

beforeAll(() => {
	globalThis.ResizeObserver = class {
		// jsdom has none, and the width it would report is stubbed below anyway.
		observe() {
			/* noop */
		}
		unobserve() {
			/* noop */
		}
		disconnect() {
			/* noop */
		}
	} as unknown as typeof ResizeObserver;
	Object.defineProperty(HTMLElement.prototype, "clientWidth", {
		configurable: true,
		get: () => VIEWPORT_PX,
	});
	Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
		configurable: true,
		value: () => ({
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			right: VIEWPORT_PX,
			bottom: 100,
			width: VIEWPORT_PX,
			height: 100,
			toJSON() {
				/* unused by the component */
			},
		}),
	});
});

function clip(startSec: number, endSec: number) {
	return {
		id: `c@${startSec}`,
		assetId: "a1",
		timelineStartSec: startSec,
		timelineEndSec: endSec,
		sourceStartSec: 0,
		sourceEndSec: endSec - startSec,
	};
}

/** By default one 30-minute clip carrying a single one-second zoom region. */
function renderTimeline(
	clips = [clip(0, TOTAL_SEC)],
	zoom = {
		id: "zoom1",
		startMs: 10_000,
		endMs: 11_000,
		depth: 3 as const,
		focus: { x: 0.5, y: 0.5 },
	},
	clipSelection: string | null = null,
	onRender?: () => void,
	timelineOverrides: Record<string, unknown> = {},
) {
	const tl = {
		clips,
		assets: [{ id: "a1", label: "rec", durationSec: TOTAL_SEC }],
		annotationRegions: [],
		speedRegions: [],
		cameraFullscreenRegions: [],
		zoomRegions: [zoom],
		trimRanges: [],
		selection: null,
		multiSelection: [],
		clipSelection,
		clearSelection: vi.fn(),
		selectRegion: vi.fn(),
		selectRegions: vi.fn(),
		deleteSelection: vi.fn(async () => {
			/* batch delete only awaits it */
		}),
		selectClip: vi.fn(),
		moveClip: vi.fn(async () => {
			/* the reorder drag only awaits it */
		}),
		removeClip: vi.fn(async () => {
			/* delete is outside these geometry assertions */
		}),
		splitClip: vi.fn(async () => {
			/* split is outside these geometry assertions */
		}),
		updateZoomSpan: vi.fn(async () => {
			/* the drag only awaits it */
		}),
		addZoom: vi.fn(async (_durationSec: number, _startSec: number) => {
			/* lane click only awaits it */
		}),
		addTilt3D: vi.fn(async (_durationSec: number, _startSec: number) => {
			/* lane click only awaits it */
		}),
		addMosaic: vi.fn(async (_durationSec: number, _startSec: number) => {
			/* lane click only awaits it */
		}),
		tilt3DRegions: [],
		mosaicRegions: [],
		...timelineOverrides,
	};
	const component = (
		<V4Timeline
			// Only the members the lanes and the clip row read are mocked; the prop
			// stays typed as the real API rather than widened to `any` (AGENTS.md).
			tl={tl as unknown as ReturnType<typeof useTimeline>}
			setCurrentTime={vi.fn()}
			playing={false}
			onTogglePlay={vi.fn()}
			onPrevClip={vi.fn()}
			onNextClip={vi.fn()}
			onEditClip={vi.fn()}
		/>
	);
	render(
		onRender ? (
			<Profiler id="timeline" onRender={() => onRender()}>
				{component}
			</Profiler>
		) : (
			component
		),
	);
	const pills = screen.queryAllByTitle("1.80×");
	return {
		pill: pills[0] as HTMLElement,
		clipEls: Array.from(document.querySelectorAll<HTMLElement>("[data-clip-id]")),
		tl,
	};
}

/** Drag a handle by `dxPx`. The move/up listeners live on `window`, so the drag
 *  is driven by pointer deltas alone — the handle may re-mount under it. */
function dragHandle(handle: Element, dxPx: number) {
	fireEvent.pointerDown(handle, { clientX: 0 });
	window.dispatchEvent(new MouseEvent("pointermove", { clientX: dxPx }));
	window.dispatchEvent(new MouseEvent("pointerup", { clientX: dxPx }));
}

/** Ctrl+wheel up = zoom in; the handler is a native listener, so dispatch real events. */
function zoomIn(notches: number) {
	const canvas = document.querySelector("[class*=tlTracks]") as HTMLElement;
	for (let i = 0; i < notches; i++) {
		fireEvent.wheel(canvas, { ctrlKey: true, deltaY: -100, clientX: 0 });
	}
}

function timelineNavigationElements() {
	const tracks = document.querySelector<HTMLElement>("[class*=tlTracks]");
	const canvas = tracks?.firstElementChild as HTMLElement | null;
	if (!tracks || !canvas) throw new Error("Timeline navigation elements were not rendered");
	return { tracks, canvas };
}

describe("V4Timeline lane pills", () => {
	it("renders the zoom lane below the video clip row", () => {
		const { pill, clipEls } = renderTimeline();
		const clipsRow = clipEls[0]?.parentElement;
		const zoomLane = pill.parentElement;
		expect(clipsRow).not.toBeNull();
		expect(zoomLane).not.toBeNull();
		expect(clipsRow?.compareDocumentPosition(zoomLane as Node) ?? 0).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
	});

	it("adds a zoom at the clicked position on the zoom lane", () => {
		const { pill, tl } = renderTimeline();
		const zoomLane = pill.parentElement;
		expect(zoomLane).not.toBeNull();

		fireEvent.pointerDown(zoomLane as HTMLElement, { clientX: VIEWPORT_PX / 2 });
		fireEvent.click(zoomLane as HTMLElement, { clientX: VIEWPORT_PX / 2 });

		expect(tl.addZoom).toHaveBeenCalledOnce();
		expect(tl.addZoom.mock.calls[0]?.[0]).toBe(1);
		expect(tl.addZoom.mock.calls[0]?.[1]).toBeCloseTo(TOTAL_SEC / 2, 6);
	});

	it("keeps the full one-second zoom inside the timeline near its end", () => {
		const { pill, tl } = renderTimeline();
		const zoomLane = pill.parentElement;
		expect(zoomLane).not.toBeNull();

		fireEvent.click(zoomLane as HTMLElement, { clientX: VIEWPORT_PX });

		expect(tl.addZoom).toHaveBeenCalledWith(1, TOTAL_SEC - 1);
	});

	it("does not add another zoom when an existing zoom pill is clicked", () => {
		const { pill, tl } = renderTimeline();

		fireEvent.click(pill, { clientX: VIEWPORT_PX / 2 });

		expect(tl.addZoom).not.toHaveBeenCalled();
	});

	it("draws a pill exactly as wide as its region, at any zoom", () => {
		// 1 s of 1800 s. The old `Math.max(1.5, …)` floor drew this as 1.5% — 27
		// seconds of ruler for a one-second region — and did it at every zoom,
		// since the floor was a percentage of the timeline rather than of the screen.
		const { pill } = renderTimeline();
		const expected = (1 / TOTAL_SEC) * 100;
		expect(Number.parseFloat(pill.style.width)).toBeCloseTo(expected, 6);

		// The canvas is what scales with zoom, so the pill's share of it must not
		// move at all — only the chrome inside it may react (below).
		zoomIn(40);
		expect(Number.parseFloat(pill.style.width)).toBeCloseTo(expected, 6);
	});

	it("keeps both resize handles reachable when the pill is thinner than they are", () => {
		// 0.5 px wide at this zoom: the handles cannot sit inside the box without
		// swallowing it whole, so they mount outside it and the body stays a move
		// target. Resizing a hairline stays possible — it is the pointer precision
		// that is coarse there, not the affordance that is missing.
		const { pill } = renderTimeline();
		const [left, right] = Array.from(pill.querySelectorAll("span"));
		expect(left.style.left).toBe("-10px");
		expect(right.style.right).toBe("-10px");
		// Nothing legible fits, so no icon/label is rendered (the title attribute
		// still carries the value on hover).
		expect(pill.textContent).toBe("");

		// Zoomed to the 50× ceiling the same second is 25 px wide and hosts its own
		// chrome again.
		zoomIn(40);
		expect(left.style.left).toBe("0px");
		expect(right.style.right).toBe("0px");
	});

	it("grows and shrinks a hairline pill from its outside handles", () => {
		// Growing is unbounded by the pill's own size: 90 px right of a 900 px canvas
		// is a tenth of the 1800 s timeline, so the 10–11 s zoom ends at 191 s.
		// The chrome re-flows inside the box as it crosses PILL_HANDLES_MIN_PX
		// mid-drag, which the gesture never notices — the deltas come from the
		// pointer and the listeners live on `window`, not on the handle.
		const { pill, tl } = renderTimeline();
		const [left, right] = Array.from(pill.querySelectorAll("span"));
		dragHandle(right, 90);
		expect(tl.updateZoomSpan).toHaveBeenCalledWith("zoom1", 10_000, 191_000);

		// Shrinking stops at the storage grid (1 ms), not at the old flat 200 ms
		// floor that refused the last fifth of a second however far you zoomed in.
		dragHandle(left, 90_000);
		expect(tl.updateZoomSpan).toHaveBeenLastCalledWith("zoom1", 10_999, 11_000);

		// 18 s short of the timeline end: 9 px away on screen, so it stays where it
		// was dropped. The snap radius used to be 1.2% of the timeline — a 21-second
		// magnet here — which is what made a grown edge jump to a clip boundary it
		// was nowhere near, the more so the longer the recording.
		dragHandle(right, 885.5);
		expect(tl.updateZoomSpan).toHaveBeenLastCalledWith("zoom1", 10_000, 1_782_000);
	});

	it("mounts only pills near the visible time window after zooming in", () => {
		const zoomRegions = Array.from({ length: 200 }, (_, index) => ({
			id: `zoom-${index}`,
			startMs: index * 9_000,
			endMs: index * 9_000 + 1_000,
			depth: 3 as const,
			focus: { x: index / 200, y: 0.5 },
		}));
		renderTimeline(undefined, undefined, null, undefined, { zoomRegions });

		expect(screen.getAllByTitle("1.80×")).toHaveLength(200);
		zoomIn(40);

		expect(screen.getAllByTitle("1.80×").length).toBeLessThan(10);
		expect(screen.getAllByTitle("1.80×").some((pill) => pill.style.left === "50%")).toBe(false);
	});

	it("keeps a coalesced pill mounted when a non-leading member is selected off-screen", () => {
		const zoomRegions = [
			{
				id: "zoom-leading",
				startMs: 900_000,
				endMs: 901_000,
				depth: 3 as const,
				focus: { x: 0.5, y: 0.5 },
			},
			{
				id: "zoom-selected",
				startMs: 901_000,
				endMs: 902_000,
				depth: 3 as const,
				focus: { x: 0.5, y: 0.5 },
			},
		];
		renderTimeline(undefined, undefined, null, undefined, {
			zoomRegions,
			selection: { kind: "zoom", id: "zoom-selected" },
			multiSelection: [{ kind: "zoom", id: "zoom-selected" }],
		});

		zoomIn(40);

		const pill = screen.getByTitle("1.80×");
		expect(pill.style.left).toBe("50%");
		expect(pill.className).toContain("lanePillSel");
	});

	it("keeps off-screen pills affected by a clip reorder mounted for the split preview", async () => {
		const clips = Array.from({ length: 100 }, (_, index) => clip(index * 18, (index + 1) * 18));
		const zoomRegions = [
			{
				id: "zoom-start",
				startMs: 1_000,
				endMs: 2_000,
				depth: 3 as const,
				focus: { x: 0.25, y: 0.5 },
			},
			{
				id: "zoom-offscreen",
				startMs: 900_000,
				endMs: 901_000,
				depth: 3 as const,
				focus: { x: 0.75, y: 0.5 },
			},
		];
		renderTimeline(clips, undefined, null, undefined, { zoomRegions });
		zoomIn(40);
		expect(screen.getAllByTitle("1.80×")).toHaveLength(1);

		const firstClip = document.querySelector<HTMLElement>('[data-clip-id="c@0"]');
		expect(firstClip).not.toBeNull();
		fireEvent.pointerDown(firstClip as HTMLElement, { button: 0, clientX: 0 });
		window.dispatchEvent(new MouseEvent("pointermove", { clientX: VIEWPORT_PX }));

		await waitFor(() => expect(screen.getAllByTitle("1.80×")).toHaveLength(2));
		window.dispatchEvent(new MouseEvent("pointerup", { clientX: VIEWPORT_PX }));
	});
});

describe("V4Timeline pointer guide", () => {
	it.each([
		["ruler", "[class*=tlRulerRow]"],
		["tracks", "[class*=tlTracks]"],
	])("shows a neutral guide while the pointer is over the %s", async (_area, selector) => {
		renderTimeline();
		const area = document.querySelector<HTMLElement>(selector);
		expect(area).not.toBeNull();

		fireEvent.pointerMove(area as HTMLElement, { clientX: VIEWPORT_PX / 2 });

		const layer = document.querySelector<HTMLElement>("[class*=tlHoverGuideLayer]");
		expect(layer).not.toBeNull();
		await waitFor(() => expect(layer).toHaveProperty("hidden", false));
		expect(
			document.querySelector<HTMLElement>(
				"[class*=tlHoverGuide]:not([class*=tlHoverGuideLayer]):not([class*=tlHoverGuideHead])",
			)?.style.transform,
		).toBe(`translate3d(${VIEWPORT_PX / 2}px, 0, 0)`);
		expect(document.querySelector("[class*=tlHoverGuideHead]")).not.toBeNull();
	});

	it("clears the neutral guide when the pointer leaves the timeline tracks", async () => {
		renderTimeline();
		const { tracks } = timelineNavigationElements();
		fireEvent.pointerMove(tracks, { clientX: VIEWPORT_PX / 2 });
		const layer = document.querySelector<HTMLElement>("[class*=tlHoverGuideLayer]");
		expect(layer).not.toBeNull();
		await waitFor(() => expect(layer).toHaveProperty("hidden", false));

		fireEvent.pointerLeave(tracks);

		expect(layer).toHaveProperty("hidden", true);
	});
});

describe("V4Timeline playhead", () => {
	it("moves from store ticks without a React commit", () => {
		useProjectStore.setState({ currentTimeSec: 0 });
		let commits = 0;
		renderTimeline(undefined, undefined, null, () => {
			commits += 1;
		});
		const playhead = document.querySelector<HTMLElement>("[data-timeline-playhead]");
		expect(playhead).not.toBeNull();
		const commitsAfterMount = commits;

		act(() => useProjectStore.getState().setCurrentTime(TOTAL_SEC / 2));

		expect(playhead?.style.left).toBe("50%");
		expect(commits).toBe(commitsAfterMount);
	});
});

describe("V4Timeline wheel navigation", () => {
	it("pans a zoomed timeline with a mouse wheel", () => {
		renderTimeline();
		zoomIn(4);
		const { tracks, canvas } = timelineNavigationElements();
		const before = canvas.style.transform;

		fireEvent.wheel(tracks, { deltaY: 120, clientX: VIEWPORT_PX / 2 });

		expect(canvas.style.transform).not.toBe(before);
	});

	it("pans a zoomed timeline with a horizontal trackpad swipe", () => {
		renderTimeline();
		zoomIn(4);
		const { tracks, canvas } = timelineNavigationElements();
		const before = canvas.style.transform;

		fireEvent.wheel(tracks, { deltaX: 80, deltaY: 2, clientX: VIEWPORT_PX / 2 });

		expect(canvas.style.transform).not.toBe(before);
	});

	it("keeps Command+wheel available for zooming", () => {
		renderTimeline();
		const { tracks, canvas } = timelineNavigationElements();
		const before = canvas.style.width;

		fireEvent.wheel(tracks, { metaKey: true, deltaY: -100, clientX: VIEWPORT_PX / 2 });

		expect(canvas.style.width).not.toBe(before);
	});
});

describe("V4Timeline clip row", () => {
	// Three clips = two junctions. As a flex row with `gap: 6px`, each junction
	// added 6px while every clip shrank proportionally to pay for it, so a clip's
	// left edge missed its true start: measured in a browser on this very fixture,
	// clip 2 by +2px and clip 3 by +6px, while the pills and ruler above them sat
	// at the true position. Being a fixed px error in a proportional layout, it was
	// worth 5 s and 15 s of timeline zoomed out but a fraction of a second zoomed
	// in — which is what reads as "the pills move when I zoom".
	const CLIPS = [clip(0, 600), clip(600, 900), clip(900, TOTAL_SEC)];
	const startsAt = (sec: number) => `${(sec / TOTAL_SEC) * 100}%`;

	it("anchors every clip to its own start time, and keeps it there under zoom", () => {
		// The zoom starts exactly where the second clip does, so the pill and
		// the clip edge under it must resolve to the very same coordinate.
		const { clipEls, pill } = renderTimeline(CLIPS, {
			id: "zoom1",
			startMs: 600_000,
			endMs: 601_000,
			depth: 3,
			focus: { x: 0.5, y: 0.5 },
		});
		expect(clipEls.map((el) => el.style.left)).toEqual([startsAt(0), startsAt(600), startsAt(900)]);
		expect(pill.style.left).toBe(clipEls[1].style.left);

		// Zoom scales the canvas these coordinates live in, so the coordinates
		// themselves must not move: same values, same agreement with the pill.
		zoomIn(40);
		expect(clipEls.map((el) => el.style.left)).toEqual([startsAt(0), startsAt(600), startsAt(900)]);
		expect(pill.style.left).toBe(clipEls[1].style.left);
	});

	it("takes the card gutter out of each clip's own width", () => {
		// The 6px is what separates two cards. Taken off the clip's width it stays
		// local to that clip; inserted between them (a flex gap) it displaced every
		// clip that followed. The 1px floor keeps a clip shorter than the gutter
		// from collapsing to nothing on a long timeline.
		const { clipEls } = renderTimeline(CLIPS);
		const widths = clipEls.map((el) => el.style.width);
		// (jsdom re-serialises the percentage to 4 decimals, hence the numeric read)
		expect(widths.map((w) => w.endsWith("- 6px)"))).toEqual([true, true, true]);
		for (const [i, durSec] of [600, 300, 900].entries()) {
			expect(Number.parseFloat(widths[i].slice("calc(".length))).toBeCloseTo(
				(durSec / TOTAL_SEC) * 100,
				3,
			);
		}
	});

	it("mounts only clips near the visible time window after zooming in", () => {
		const clips = Array.from({ length: 100 }, (_, index) => clip(index * 18, (index + 1) * 18));
		renderTimeline(clips);

		// The initial overview needs every card. At the 50x zoom ceiling, only
		// the first viewport plus overscan should keep real clip-card DOM alive.
		expect(document.querySelectorAll("[data-clip-id]")).toHaveLength(100);
		zoomIn(40);

		const mountedIds = Array.from(document.querySelectorAll<HTMLElement>("[data-clip-id]"), (el) =>
			el.getAttribute("data-clip-id"),
		);
		expect(mountedIds.length).toBeLessThan(10);
		expect(mountedIds).toContain("c@0");
		expect(mountedIds).not.toContain("c@900");
	});

	it("keeps an off-screen selected clip mounted for its controls", () => {
		const clips = Array.from({ length: 100 }, (_, index) => clip(index * 18, (index + 1) * 18));
		renderTimeline(clips, undefined, "c@900");

		zoomIn(40);

		expect(document.querySelector('[data-clip-id="c@900"]')).not.toBeNull();
	});

	it("keeps the dragged clip and displaced off-screen siblings mounted", async () => {
		const clips = Array.from({ length: 100 }, (_, index) => clip(index * 18, (index + 1) * 18));
		renderTimeline(clips);
		zoomIn(40);
		const firstClip = document.querySelector<HTMLElement>('[data-clip-id="c@0"]');
		expect(firstClip).not.toBeNull();

		fireEvent.pointerDown(firstClip as HTMLElement, { button: 0, clientX: 0 });
		window.dispatchEvent(new MouseEvent("pointermove", { clientX: VIEWPORT_PX }));

		await waitFor(() => expect(document.querySelector('[data-clip-id="c@900"]')).not.toBeNull());
		window.dispatchEvent(new MouseEvent("pointerup", { clientX: VIEWPORT_PX }));
	});
});

describe("V4Timeline stacked & collapsible effect lanes", () => {
	it("packs non-overlapping zoom, tilt3D, and mosaic pills into a single stacked row", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		renderTimeline(undefined, undefined, null, undefined, {
			zoomRegions: [
				{ id: "z1", startMs: 10_000, endMs: 12_000, depth: 3 as const, focus: { x: 0.5, y: 0.5 } },
			],
			tilt3DRegions: [
				{
					id: "t1",
					startMs: 20_000,
					endMs: 22_000,
					rotationX: 12,
					rotationY: 0,
					rotationZ: 0,
				},
			],
			mosaicRegions: [
				{
					id: "m1",
					startMs: 30_000,
					endMs: 32_000,
					style: "pixelate" as const,
				},
			],
		});

		expect(screen.getByTestId("timeline-effect-lane-0")).toBeInTheDocument();
		expect(screen.queryByTestId("timeline-effect-lane-1")).toBeNull();
		expect(screen.getByTitle("1.80×")).toBeInTheDocument();
		expect(screen.getByTitle("3D 12°")).toBeInTheDocument();
		expect(screen.getByTitle("labels.mosaicPixelate")).toBeInTheDocument();
	});

	it("spills overlapping effects into additional stacked rows", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		renderTimeline(undefined, undefined, null, undefined, {
			zoomRegions: [
				{ id: "z1", startMs: 10_000, endMs: 15_000, depth: 3 as const, focus: { x: 0.5, y: 0.5 } },
			],
			tilt3DRegions: [
				{
					id: "t1",
					startMs: 12_000,
					endMs: 16_000,
					rotationX: 15,
					rotationY: 0,
					rotationZ: 0,
				},
			],
		});

		expect(screen.getByTestId("timeline-effect-lane-0")).toBeInTheDocument();
		expect(screen.getByTestId("timeline-effect-lane-1")).toBeInTheDocument();
	});

	it("adds effects at the playhead via the quick-add dock chips in stacked mode", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		useProjectStore.setState({ currentTimeSec: 42 });
		const { tl } = renderTimeline();

		fireEvent.click(screen.getByTestId("timeline-quick-add-trigger"));
		fireEvent.click(screen.getByTestId("timeline-quick-add-tilt3d"));
		expect(tl.addTilt3D).toHaveBeenCalledWith(1, 42);

		fireEvent.click(screen.getByTestId("timeline-quick-add-mosaic"));
		expect(tl.addMosaic).toHaveBeenCalledWith(1, 42);
	});

	it("collapses empty tilt3D and mosaic lanes in separated mode until expanded on demand", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		renderTimeline();

		fireEvent.click(screen.getByTestId("timeline-view-options-trigger"));
		fireEvent.click(screen.getByTestId("timeline-effect-layout-toggle"));

		expect(screen.getByTestId("timeline-zoom-lane")).toBeInTheDocument();
		expect(screen.queryByTestId("timeline-tilt3d-lane")).toBeNull();
		expect(screen.queryByTestId("timeline-mosaic-lane")).toBeNull();

		fireEvent.click(screen.getByTestId("timeline-expand-tilt3d-lane"));
		expect(screen.getByTestId("timeline-tilt3d-lane")).toBeInTheDocument();

		fireEvent.click(screen.getByTestId("timeline-expand-mosaic-lane"));
		expect(screen.getByTestId("timeline-mosaic-lane")).toBeInTheDocument();
		expect(screen.queryByTestId("timeline-lane-dock")).toBeNull();
		localStorage.removeItem("os-editor-timeline-effect-layout");
	});

	it("places the quick-add chip dock inside the top timeline toolbar", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		renderTimeline();

		const toolbar = document.querySelector("[class*=tlToolbar]");
		const dock = screen.getByTestId("timeline-lane-dock");
		expect(toolbar).not.toBeNull();
		expect(toolbar?.contains(dock)).toBe(true);
	});

	it("marquee-selects intersecting effect pills and suppresses accidental lane click on release", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		const { tl } = renderTimeline(undefined, undefined, null, undefined, {
			zoomRegions: [
				{ id: "z1", startMs: 10_000, endMs: 12_000, depth: 3 as const, focus: { x: 0.5, y: 0.5 } },
			],
			tilt3DRegions: [
				{
					id: "t1",
					startMs: 20_000,
					endMs: 22_000,
					rotationX: 12,
					rotationY: 0,
					rotationZ: 0,
				},
			],
		});

		const lane = screen.getByTestId("timeline-effect-lane-0");
		fireEvent.pointerDown(lane, { button: 0, clientX: 0, clientY: 0 });
		act(() => {
			window.dispatchEvent(new MouseEvent("pointermove", { clientX: VIEWPORT_PX, clientY: 100 }));
		});

		expect(screen.getByTestId("timeline-marquee-box")).toBeInTheDocument();
		expect(tl.selectRegions).toHaveBeenCalledWith(
			[
				{ kind: "zoom", id: "z1" },
				{ kind: "tilt3d", id: "t1" },
			],
			{ additive: false },
		);

		act(() => {
			window.dispatchEvent(new MouseEvent("pointerup", { clientX: VIEWPORT_PX, clientY: 100 }));
		});
		expect(screen.queryByTestId("timeline-marquee-box")).toBeNull();

		// Browser click fired right after a marquee drag must not create a stray zoom.
		fireEvent.click(lane, { clientX: VIEWPORT_PX / 2 });
		expect(tl.addZoom).not.toHaveBeenCalled();
	});

	it("shows a batch selection bar in the toolbar when multiple effects are selected", () => {
		localStorage.removeItem("os-editor-timeline-effect-layout");
		const handles = [
			{ kind: "zoom" as const, id: "z1" },
			{ kind: "tilt3d" as const, id: "t1" },
		];
		const { tl } = renderTimeline(undefined, undefined, null, undefined, {
			multiSelection: handles,
			selection: handles[1],
		});

		expect(screen.getByTestId("timeline-selection-bar")).toBeInTheDocument();
		fireEvent.click(screen.getByTestId("timeline-delete-selected"));
		expect(tl.deleteSelection).toHaveBeenCalledOnce();

		fireEvent.click(screen.getByTestId("timeline-clear-selected"));
		expect(tl.clearSelection).toHaveBeenCalled();
	});
});

describe("V4Timeline magnetic snapping", () => {
	it("snaps a moving pill's trailing edge to another effect pill and bypasses snap when Alt is held", () => {
		localStorage.removeItem("os-editor-timeline-snap");
		// 1800s over 900px = 0.5 px/s, so 8px snap threshold = 16s.
		const { tl } = renderTimeline(undefined, undefined, null, undefined, {
			zoomRegions: [
				{
					id: "z1",
					startMs: 100_000,
					endMs: 150_000,
					depth: 3 as const,
					focus: { x: 0.5, y: 0.5 },
				},
			],
			tilt3DRegions: [
				{
					id: "t1",
					startMs: 300_000,
					endMs: 360_000,
					rotationX: 10,
					rotationY: 0,
					rotationZ: 0,
				},
			],
		});

		const zoomPill = document.querySelector<HTMLElement>('[data-pill-id="z1"]');
		expect(zoomPill).not.toBeNull();

		// Move right by 72px (= +144s): raw span is [244s, 294s], trailing edge is 6s (3px) from 300s → snaps to [250s, 300s].
		fireEvent.pointerDown(zoomPill as HTMLElement, { button: 0, clientX: 0 });
		window.dispatchEvent(new MouseEvent("pointermove", { clientX: 72 }));
		window.dispatchEvent(new MouseEvent("pointerup", { clientX: 72 }));
		expect(tl.updateZoomSpan).toHaveBeenLastCalledWith("z1", 250_000, 300_000);

		// Holding Alt bypasses snapping, landing at exact [244s, 294s].
		fireEvent.pointerDown(zoomPill as HTMLElement, { button: 0, clientX: 0 });
		window.dispatchEvent(new MouseEvent("pointermove", { clientX: 72, altKey: true }));
		window.dispatchEvent(new MouseEvent("pointerup", { clientX: 72, altKey: true }));
		expect(tl.updateZoomSpan).toHaveBeenLastCalledWith("z1", 244_000, 294_000);
	});

	it("toggles magnetic snapping via the toolbar button and N shortcut", () => {
		localStorage.removeItem("os-editor-timeline-snap");
		renderTimeline();

		fireEvent.click(screen.getByTestId("timeline-view-options-trigger"));
		const toggle = screen.getByTestId("timeline-snap-toggle");
		expect(toggle).toHaveAttribute("aria-pressed", "true");

		fireEvent.click(toggle);
		expect(toggle).toHaveAttribute("aria-pressed", "false");

		fireEvent.keyDown(window, { key: "n" });
		expect(toggle).toHaveAttribute("aria-pressed", "true");
		localStorage.removeItem("os-editor-timeline-snap");
	});
});
