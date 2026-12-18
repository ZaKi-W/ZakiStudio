import { describe, expect, it } from "vitest";
import { removeClip, rippleDeleteSmartMarkers, splitClip } from "../document/timeline";
import { createEmptyDocument, smartMarkerSchema, timelineSchema } from "../schema";
import {
	buildSmartMarkerInputs,
	dismissSmartMarker,
	projectSmartMarkers,
	transcriptFingerprint,
} from "./smart-markers";

function fixture() {
	const doc = createEmptyDocument({ title: "Test", projectId: "test" });
	doc.assets.push({
		id: "a",
		label: "test",
		kind: "video",
		originalPath: "test.mov",
		durationSec: 6,
		cameraTrack: null,
	});
	doc.timeline.clips = ["first", "second"].map((id, i) => ({
		id,
		assetId: "a",
		sourceStartSec: 1,
		sourceEndSec: 6,
		timelineStartSec: i * 5,
		timelineEndSec: i * 5 + 5,
		wordRefs: [],
		origin: "user",
		reason: "",
	}));
	doc.transcript = {
		assetId: "a",
		language: "en",
		segments: [
			{ id: "s", kind: "speech", startSec: 0, endSec: 4, text: "Hi there", wordIds: ["w", "z"] },
			{ id: "t", kind: "speech", startSec: 5, endSec: 6, text: "Bye", wordIds: [] },
		],
		words: [
			{ id: "w", segmentId: "s", startSec: 0, endSec: 2, text: "Hi" },
			{ id: "z", segmentId: "s", startSec: 3, endSec: 4, text: "there" },
		],
	};
	doc.timeline.smartMarkers = [2, 4].map((startSec) =>
		smartMarkerSchema.parse({
			id: String(startSec),
			kind: "silence",
			clipId: "first",
			assetId: "a",
			startSec,
			endSec: startSec + 1,
			cutStartSec: startSec + 0.1,
			cutEndSec: startSec + 0.8,
			padStartSec: 0.1,
			padEndSec: 0.2,
		}),
	);
	return doc;
}

describe("smart markers", () => {
	it("loads older timelines and defaults marker status", () => {
		expect(timelineSchema.parse({}).smartMarkers).toEqual([]);
		expect(fixture().timeline.smartMarkers[0].status).toBe("active");
	});
	it("uses word gaps and segment fallback, clips speech and detects edits", () => {
		const d = fixture();
		const [input] = buildSmartMarkerInputs(d, { minSilenceSec: 0.6 });
		expect(input.speech[0]).toMatchObject({ startSec: 3, text: "there" });
		expect(JSON.stringify(input)).not.toContain("Hi");
		expect(input.silences.map((s) => s.startSec)).toEqual([2, 4]);
		expect(input.silences[1]).toMatchObject({
			prevText: "there",
			nextText: "Bye",
			durationSec: 1,
		});
		expect(buildSmartMarkerInputs(d, { minSilenceSec: 1.1 })[0].silences).toEqual([]);
		if (d.transcript) d.transcript.segments[0].text = "Hello";
		expect(transcriptFingerprint(d)).not.toBe(input.transcriptFingerprint);
	});
	it("never sends out-of-clip or partially trimmed transcript text as context", () => {
		const d = fixture();
		d.timeline.clips[0].sourceEndSec = 5;
		d.timeline.trimRanges.push({
			id: "t-second",
			clipId: "second",
			assetId: "a",
			startSec: 3.5,
			endSec: 5.5,
			origin: "user",
			reason: "",
		});
		const [first, second] = buildSmartMarkerInputs(d);
		expect(first.silences.at(-1)).toMatchObject({ startSec: 4, endSec: 5, nextText: "" });
		expect(JSON.stringify(first)).not.toContain("Bye");
		expect(second.speech).toEqual([]);
		expect(second.silences).toMatchObject([{ startSec: 2, endSec: 3, prevText: "", nextText: "" }]);
	});
	it("excludes trims only on their own clip", () => {
		const d = fixture();
		d.timeline.trimRanges.push({
			id: "t-first",
			clipId: "first",
			assetId: "a",
			startSec: 2,
			endSec: 3,
			origin: "user",
			reason: "",
		});
		const inputs = buildSmartMarkerInputs(d, { minSilenceSec: 0.6 });
		expect(inputs.map((i) => i.silences.length)).toEqual([1, 2]);
	});
	it("rejects a cut if captions changed after rendering the suggestions", () => {
		const doc = fixture();
		doc.timeline.smartMarkers[0].transcriptFingerprint = transcriptFingerprint(doc);
		if (doc.transcript) doc.transcript.segments[0].text = "Updated";
		expect(rippleDeleteSmartMarkers(doc, ["2", "4"])).toBe(doc);
	});
	it("ripple-deletes only active markers, shrinks timeline duration, and keeps sibling clips intact", () => {
		const d = dismissSmartMarker(fixture(), "4");
		const result = rippleDeleteSmartMarkers(d, ["2", "4"]);
		expect(d.timeline.clips).toHaveLength(2);
		// Clip "first" [1..6] sliced by [2.1..2.8] becomes [1..2.1] + [2.8..6], total duration drops by 0.7s.
		expect(result.timeline.clips).toHaveLength(3);
		expect(result.timeline.clips[0]).toMatchObject({ sourceStartSec: 1, sourceEndSec: 2.1 });
		expect(result.timeline.clips[1]).toMatchObject({ sourceStartSec: 2.8, sourceEndSec: 6 });
		expect(result.timeline.clips[2]).toMatchObject({
			id: "second",
			sourceStartSec: 1,
			sourceEndSec: 6,
		});
		expect(result.timeline.clips[2].timelineEndSec).toBeCloseTo(9.3, 5);
		expect(result.timeline.smartMarkers.map((m) => m.status)).toEqual(["dismissed"]);
	});
	it("subtracts existing cuts from projected savings on the correct clip", () => {
		const doc = fixture();
		doc.timeline.trimRanges.push({
			id: "t",
			clipId: "first",
			assetId: "a",
			origin: "user",
			reason: "",
			startSec: 2.5,
			endSec: 5,
		});
		const projected = projectSmartMarkers(doc.timeline);
		expect(projected).toHaveLength(1);
		expect(projected[0].savings).toBeCloseTo(0.4);
		expect(projected[0].span).toEqual({ start: 1, end: 2 });
	});
	it("rejects a cut if captions changed after rendering the suggestions", () => {
		const doc = fixture();
		doc.timeline.smartMarkers[0].transcriptFingerprint = transcriptFingerprint(doc);
		if (doc.transcript) doc.transcript.segments[0].text = "Updated";
		expect(rippleDeleteSmartMarkers(doc, ["2", "4"])).toBe(doc);
	});
	it("ripple-deletes multiple markers on the same clip without touching sibling clips", () => {
		const d = fixture();
		const result = rippleDeleteSmartMarkers(d, ["2", "4"]);
		// [1..6] minus [2.1..2.8] and [4.1..4.8] -> 3 pieces on first clip + untouched second clip.
		expect(result.timeline.clips).toHaveLength(4);
		expect(result.timeline.clips.at(-1)?.id).toBe("second");
		expect(result.timeline.clips.at(-1)?.timelineEndSec).toBeCloseTo(8.6, 5);
	});
	it("reanchors both halves of split markers and removes orphans", () => {
		const d = splitClip(fixture(), "first", 1.5);
		expect(d.timeline.smartMarkers).toHaveLength(3);
		expect(d.timeline.smartMarkers[0].cutEndSec).toBe(2.5);
		expect(d.timeline.smartMarkers[1].cutStartSec).toBe(2.5);
		expect(removeClip(d, "first").timeline.smartMarkers.map((m) => m.clipId)).toEqual(
			Array(2).fill(d.timeline.clips[1].id),
		);
	});
});
