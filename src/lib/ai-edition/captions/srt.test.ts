import { describe, expect, it } from "vitest";
import { createEmptyDocument } from "../schema";
import {
	buildDocumentSrt,
	deriveSrtExportPath,
	formatSrtTimestamp,
	serializeCuesToSrt,
} from "./srt";

describe("SRT subtitle export", () => {
	it("formats SRT timestamps with zero-padded HH:MM:SS,mmm", () => {
		expect(formatSrtTimestamp(0)).toBe("00:00:00,000");
		expect(formatSrtTimestamp(2450)).toBe("00:00:02,450");
		expect(formatSrtTimestamp(3_661_009)).toBe("01:01:01,009");
	});

	it("derives companion .srt paths from video paths", () => {
		expect(deriveSrtExportPath("/Users/test/My Video.mp4")).toBe("/Users/test/My Video.srt");
		expect(deriveSrtExportPath("C:\\Exports\\clip.MP4")).toBe("C:\\Exports\\clip.srt");
	});

	it("serializes single-language and bilingual cues cleanly", () => {
		const srt = serializeCuesToSrt([
			{ id: "1", startMs: 0, endMs: 2100, text: "你好世界", secondaryText: "Hello world" },
			{ id: "2", startMs: 2100, endMs: 4000, text: "第二句" },
		]);
		expect(srt).toBe(
			[
				"1",
				"00:00:00,000 --> 00:00:02,100",
				"你好世界",
				"Hello world",
				"",
				"2",
				"00:00:02,100 --> 00:00:04,000",
				"第二句",
				"",
			].join("\n"),
		);
	});

	function makeDocument(startSec = 0.5, endSec = 2.5) {
		const doc = createEmptyDocument({ projectId: "p1", title: "Demo" });
		doc.assets = [
			{
				id: "a1",
				kind: "video",
				label: "demo.mp4",
				originalPath: "/demo.mp4",
				durationSec: 10,
				cameraTrack: null,
			},
		];
		doc.timeline.clips = [
			{
				id: "c1",
				assetId: "a1",
				sourceStartSec: 0,
				sourceEndSec: 10,
				timelineStartSec: 0,
				timelineEndSec: 10,
				wordRefs: [],
				origin: "user",
				reason: "",
			},
		];
		doc.transcripts = [
			{
				assetId: "a1",
				language: "zh",
				segments: [
					{
						id: "seg_1",
						kind: "speech",
						startSec,
						endSec,
						text: "欢迎使用 ZakiStudio。",
						wordIds: ["w1"],
					},
				],
				words: [
					{
						id: "w1",
						segmentId: "seg_1",
						startSec,
						endSec,
						text: "欢迎使用 ZakiStudio。",
					},
				],
			},
		];
		doc.legacyEditor = { captions: { enabled: false } };

		return doc;
	}

	it("projects speed regions after a leading trim", () => {
		const doc = makeDocument(6, 8);
		doc.timeline.trimRanges = [
			{ id: "t", assetId: "a1", startSec: 0, endSec: 2, origin: "user", reason: "" },
		];
		doc.legacyEditor = { speedRegions: [{ id: "s", startMs: 4000, endMs: 6000, speed: 2 }] };
		expect(buildDocumentSrt(doc).srt).toContain("00:00:03,000 --> 00:00:05,000");
	});

	it("uses source anchors on both sides of a cut and honors first-match speed", () => {
		const doc = makeDocument(6, 8);
		doc.timeline.trimRanges = [
			{ id: "t", assetId: "a1", startSec: 2, endSec: 4, origin: "user", reason: "" },
		];
		doc.legacyEditor = {
			speedRegions: [
				{
					id: "s",
					clipId: "c1",
					sourceStartSec: 0,
					sourceEndSec: 7,
					startMs: 1000,
					endMs: 8000,
					speed: 2,
				},
				{ id: "overlap", startMs: 4000, endMs: 8000, speed: 0.5 },
			],
		};
		expect(buildDocumentSrt(doc).srt).toContain("00:00:02,000 --> 00:00:04,500");
	});

	it("builds SRT from a document even when burned-in captions are disabled", () => {
		const { srt, cueCount } = buildDocumentSrt(makeDocument());
		expect(cueCount).toBe(1);
		expect(srt).toContain("00:00:00,500 --> 00:00:02,500");
		expect(srt).toContain("欢迎使用 ZakiStudio");
	});
});
