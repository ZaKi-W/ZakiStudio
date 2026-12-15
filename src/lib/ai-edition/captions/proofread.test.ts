import { describe, expect, it } from "vitest";
import { createEmptyDocument } from "../schema";
import { applyProofreadCorrections } from "./proofread";

import { getCaptionTranslations, putCaptionTranslation } from "./translations";

describe("applyProofreadCorrections", () => {
	it.each([
		"world.",
		"world\nagain.",
	])("invalidates the entire phrase when editing a later segment to %s", (text) => {
		const doc = createEmptyDocument({ projectId: "p", title: "Demo" });
		doc.transcripts = [
			{
				assetId: "a",
				language: "en",
				words: [],
				segments: ["Hello", "word.", "Goodbye"].map((value, i) => ({
					id: String(i),
					kind: "speech" as const,
					startSec: i,
					endSec: i + 1,
					text: value,
					wordIds: [],
				})),
			},
		];
		const translated = putCaptionTranslation(doc, {
			assetId: "a",
			language: "fr",
			label: "French",
			segments: { "u:0": "old", "u:2": "bye" },
		});
		const result = applyProofreadCorrections(translated, "a", { "1": text });
		expect(getCaptionTranslations(result.document).fr.byAsset.a).toEqual({ "u:2": "bye" });
	});

	it("merges corrections into current edits without touching manually edited segments", () => {
		const doc = createEmptyDocument({ projectId: "p", title: "New title" });
		const source = {
			assetId: "a",
			language: "en",
			words: [],
			segments: ["Helo", "word"].map((text, i) => ({
				id: String(i),
				kind: "speech" as const,
				startSec: i,
				endSec: i + 1,
				text,
				wordIds: [],
			})),
		};
		doc.transcripts = [
			{ ...source, segments: [source.segments[0], { ...source.segments[1], text: "manual" }] },
		];
		const result = applyProofreadCorrections(doc, "a", { "0": "Hello", "1": "world" }, source);
		expect(result.document.project.title).toBe("New title");
		expect(result.document.transcripts[0].segments.map((s) => s.text)).toEqual(["Hello", "manual"]);
		expect(result.changedCount).toBe(1);
	});

	it("updates only changed segments while preserving timestamps and rebuilding words", () => {
		const doc = createEmptyDocument({ projectId: "proj_1", title: "Demo" });
		const transcript = {
			assetId: "asset_1",
			language: "zh",
			segments: [
				{
					id: "seg_1",
					kind: "speech" as const,
					startSec: 0,
					endSec: 1.5,
					text: "欢迎使用扎基工作室",
					wordIds: ["word_1"],
				},
				{
					id: "seg_2",
					kind: "speech" as const,
					startSec: 1.5,
					endSec: 3.0,
					text: "今天测试字幕",
					wordIds: ["word_2"],
				},
			],
			words: [
				{ id: "word_1", segmentId: "seg_1", startSec: 0, endSec: 1.5, text: "欢迎使用扎基工作室" },
				{ id: "word_2", segmentId: "seg_2", startSec: 1.5, endSec: 3.0, text: "今天测试字幕" },
			],
		};
		doc.transcript = transcript;
		doc.transcripts = [transcript];

		const res = applyProofreadCorrections(doc, "asset_1", {
			seg_1: "欢迎使用 ZakiStudio",
			seg_2: "今天测试字幕",
			seg_nonexistent: "ignored",
		});

		expect(res.changedCount).toBe(1);
		const updated = res.document.transcripts[0];
		expect(updated.segments[0].text).toBe("欢迎使用 ZakiStudio");
		expect(updated.segments[0].startSec).toBe(0);
		expect(updated.segments[0].endSec).toBe(1.5);
		expect(updated.segments[0].wordIds).toHaveLength(2);
		expect(updated.segments[1].text).toBe("今天测试字幕");
		expect(updated.segments[1].wordIds).toEqual(["word_2"]);
		expect(res.document.transcript?.segments[0].text).toBe("欢迎使用 ZakiStudio");
	});

	it("splits long segments on newlines into proportionally timed short screens", () => {
		const doc = createEmptyDocument({ projectId: "proj_2", title: "SplitDemo" });
		const transcript = {
			assetId: "asset_1",
			language: "zh",
			segments: [
				{
					id: "seg_1",
					kind: "speech" as const,
					startSec: 0,
					endSec: 6,
					text: "那在以前没有AI的时候，你有一个想法，第一步就是调研，前期准备就两三天。",
					wordIds: ["word_1"],
				},
			],
			words: [
				{
					id: "word_1",
					segmentId: "seg_1",
					startSec: 0,
					endSec: 6,
					text: "那在以前没有AI的时候，你有一个想法，第一步就是调研，前期准备就两三天。",
				},
			],
		};
		doc.transcript = transcript;
		doc.transcripts = [transcript];

		const res = applyProofreadCorrections(doc, "asset_1", {
			seg_1: "那在以前没有 AI 的时候\n你有一个想法，第一步就是调研\n前期准备就两三天",
		});

		expect(res.changedCount).toBe(1);
		const segs = res.document.transcripts[0].segments;
		expect(segs).toHaveLength(3);
		expect(segs[0].id).toBe("seg_1");
		expect(segs[0].startSec).toBe(0);
		expect(segs[1].startSec).toBeCloseTo(segs[0].endSec, 5);
		expect(segs[2].startSec).toBeCloseTo(segs[1].endSec, 5);
		expect(segs[2].endSec).toBe(6);
		expect(segs.map((s) => s.text)).toEqual([
			"那在以前没有 AI 的时候",
			"你有一个想法，第一步就是调研",
			"前期准备就两三天",
		]);
	});
});
