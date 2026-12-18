// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyDocument, smartMarkerSchema } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { clearHistory, redo, undo } from "@/lib/ai-edition/store/undo";
import { SmartMarkerLayer, SmartMarkerTools } from "./SmartMarkers";

const mocks = vi.hoisted(() => ({ save: vi.fn(), analyzeSmartMarkers: vi.fn() }));
vi.mock("@/native/client", () => ({ nativeBridgeClient: { aiEdition: mocks } }));
vi.mock("@/contexts/I18nContext", () => ({ useScopedT: () => (key: string) => key }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

const timeline = () => useProjectStore.getState().document!.timeline;
function mount() {
	const seek = vi.fn();

	render(
		<>
			<SmartMarkerTools ready />
			<SmartMarkerLayer
				total={20}
				pxPerSec={100}
				viewport={{ startSec: 0, endSec: 20 }}
				seek={seek}
			/>
		</>,
	);
	return { seek };
}
function click(name: string) {
	fireEvent.click(screen.getByRole("button", { name: "smartMarkers." + name }));
}

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe = vi.fn();
			unobserve = vi.fn();
			disconnect = vi.fn();
		},
	);
	vi.clearAllMocks();
	clearHistory();
	const doc = createEmptyDocument({ title: "Test", projectId: "p" });
	doc.timeline.clips = [
		{
			id: "c",
			assetId: "a",
			sourceStartSec: 10,
			sourceEndSec: 20,
			timelineStartSec: 2,
			timelineEndSec: 12,
			wordRefs: [],
			reason: "",
			origin: "user",
		},
	];
	doc.transcripts = [
		{
			assetId: "a",
			language: "en",
			words: [],
			segments: [{ id: "s", kind: "speech", text: "Hello", wordIds: [], startSec: 10, endSec: 11 }],
		},
	];
	doc.timeline.smartMarkers = [11, 13, 15, 17].map((startSec, i) =>
		smartMarkerSchema.parse({
			id: String(i),
			assetId: "a",
			clipId: "c",
			kind: i === 3 ? "duplicate" : "silence",
			startSec,
			endSec: startSec + 1,
			cutStartSec: startSec + 0.2,
			cutEndSec: startSec + 0.9,
			padStartSec: 0.2,
			padEndSec: 0.1,
			reason: "Pause",
		}),
	);
	useProjectStore.setState({ document: doc, projectId: "p", playing: false, currentTimeSec: 0 });
	mocks.save.mockImplementation(async (document) => ({ success: true, document }));
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("timeline markers", () => {
	it("shows suggestions before any cut and clears them without editing video", async () => {
		const markers = timeline().smartMarkers;
		timeline().smartMarkers = [];
		mocks.analyzeSmartMarkers.mockResolvedValueOnce({ markers });
		mount();
		click("analyze");
		expect(await screen.findByRole("button", { name: "smartMarkers.silence 3.00s" })).toBeTruthy();
		expect(timeline().trimRanges).toEqual([]);
		expect(mocks.save).toHaveBeenCalledOnce();
		click("clear");
		await waitFor(() => expect(timeline().smartMarkers).toEqual([]));
		expect(timeline().trimRanges).toEqual([]);
	});
	it("seeks, previews the bounded context and ripple-cuts only the padded middle", async () => {
		const { seek } = mount();
		click("silence 3.00s");
		expect(screen.getByText("Pause")).toBeTruthy();
		expect(seek).toHaveBeenCalledWith(2.7);
		click("preview");
		expect(seek).toHaveBeenCalledWith(2.5, 4.5);
		click("cut");
		await waitFor(() => expect(timeline().clips).toHaveLength(2));
		expect(timeline().clips[0]).toMatchObject({
			sourceStartSec: 10,
			sourceEndSec: 11.2,
			timelineStartSec: 0,
		});
		expect(timeline().clips[0].timelineEndSec).toBeCloseTo(1.2, 5);
		expect(timeline().clips[1]).toMatchObject({
			sourceStartSec: 11.9,
			sourceEndSec: 20,
		});
		expect(timeline().clips[1].timelineStartSec).toBeCloseTo(1.2, 5);
		expect(timeline().clips[1].timelineEndSec).toBeCloseTo(9.3, 5);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(timeline().smartMarkers.some((m) => m.id === "0")).toBe(false);
	});
	it("skips dismissed suggestions and restores the entire batch on one undo", async () => {
		mount();
		click("silence 3.00s");
		click("dismiss");
		await waitFor(() => expect(timeline().smartMarkers[0].status).toBe("dismissed"));
		click("cutSilence");
		await waitFor(() => expect(timeline().clips).toHaveLength(3));
		expect(mocks.save).toHaveBeenCalledTimes(2);
		const totalAfterSilenceCut = timeline().clips.at(-1)!.timelineEndSec;
		expect(totalAfterSilenceCut).toBeCloseTo(8.6, 5);
		// Remaining dismissed silence + active duplicate marker stay anchored on the sliced clips.
		expect(timeline().smartMarkers.map((m) => m.status)).toEqual(["dismissed", "active"]);
		act(() => {
			undo();
		});
		expect(timeline().clips).toHaveLength(1);
		expect(timeline().smartMarkers[1].status).toBe("active");
		act(() => {
			redo();
		});
		expect(timeline().clips).toHaveLength(3);
		click("cutDuplicate");
		await waitFor(() => expect(timeline().clips).toHaveLength(4));
		expect(timeline().clips.at(-1)!.timelineEndSec).toBeCloseTo(7.9, 5);
	});
	it("ignores a late save response after undo", async () => {
		let finish: () => void = vi.fn();
		mocks.save.mockImplementationOnce(
			(document) =>
				new Promise((resolve) => {
					finish = () => resolve({ success: true, document });
				}),
		);
		mount();
		click("cutDuplicate");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		act(() => {
			undo();
		});
		await act(async () => finish());
		expect(timeline().clips).toHaveLength(1);
	});
	it("blocks single and bulk cuts until stale suggestions are refreshed", async () => {
		for (const marker of timeline().smartMarkers) marker.transcriptFingerprint = "old";
		mount();
		click("cutDuplicate");
		click("duplicate 9.00s");
		expect(screen.getByRole("button", { name: "smartMarkers.cut" }).hasAttribute("disabled")).toBe(
			true,
		);
		click("cut");
		expect(mocks.save).not.toHaveBeenCalled();
		expect(timeline().clips).toHaveLength(1);
		click("close");
		mocks.analyzeSmartMarkers.mockResolvedValueOnce({ markers: [] });
		click("stale");
		await waitFor(() => expect(timeline().smartMarkers).toEqual([]));
	});
	it("discards stale analysis", async () => {
		mocks.analyzeSmartMarkers.mockImplementationOnce(async () => {
			const doc = useProjectStore.getState().document!;
			useProjectStore.setState({ document: { ...doc, transcripts: [] } });
			return { markers: [] };
		});
		mount();
		click("refresh");
		await waitFor(() => expect(toast.info).toHaveBeenCalledWith("smartMarkers.changed"));
		expect(mocks.save).not.toHaveBeenCalled();
	});
	it("allows retry after a provider failure and reports empty results", async () => {
		mocks.analyzeSmartMarkers
			.mockRejectedValueOnce(new Error())
			.mockResolvedValueOnce({ markers: [] });
		mount();
		click("refresh");
		await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
		click("refresh");
		await waitFor(() => expect(toast.info).toHaveBeenCalledWith("smartMarkers.empty"));
		expect(timeline().smartMarkers).toEqual([]);
	});
});
