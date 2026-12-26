import { describe, expect, it } from "vitest";
import { createEmptyDocument } from "../../src/lib/ai-edition/schema";
import {
	buildVfxDirectorPrompt,
	computeEditFingerprint,
	computeKeptSegments,
	computeSourceMediaFingerprint,
} from "./vfx-packaging-service";

function buildEditedDoc() {
	const doc = createEmptyDocument({ projectId: "proj-vfx", title: "Demo Project" });
	doc.assets.push({
		id: "asset-1",
		kind: "video",
		label: "demo.mp4",
		originalPath: "/tmp/demo.mp4",
		cameraTrack: null,
		durationSec: 20,
	});
	doc.timeline.clips.push({
		id: "clip-1",
		assetId: "asset-1",
		sourceStartSec: 2,
		sourceEndSec: 16,
		timelineStartSec: 0,
		timelineEndSec: 14,
		wordRefs: [],
		origin: "user",
		reason: "",
	});
	doc.timeline.trimRanges.push(
		{
			id: "trim-1",
			assetId: "asset-1",
			clipId: "clip-1",
			startSec: 5,
			endSec: 7,
			origin: "user",
			reason: "",
		},
		{
			id: "trim-2",
			assetId: "asset-1",
			clipId: "clip-1",
			startSec: 6.5,
			endSec: 9,
			origin: "user",
			reason: "",
		},
	);
	return doc;
}

describe("vfx-packaging-service pure helpers", () => {
	it("computes kept segments accurately with overlapping trims merged", () => {
		const doc = buildEditedDoc();
		const segments = computeKeptSegments(doc);
		expect(segments).toEqual([
			{
				assetId: "asset-1",
				filePath: "/tmp/demo.mp4",
				sourceStartSec: 2,
				sourceEndSec: 5,
				virtualStartSec: 0,
				virtualEndSec: 3,
			},
			{
				assetId: "asset-1",
				filePath: "/tmp/demo.mp4",
				sourceStartSec: 9,
				sourceEndSec: 16,
				virtualStartSec: 3,
				virtualEndSec: 10,
			},
		]);
	});

	it("changes editFingerprint when clips or trims change, and stays stable otherwise", () => {
		const docA = buildEditedDoc();
		const fpA = computeEditFingerprint(docA);

		const docSameEdit = buildEditedDoc();
		docSameEdit.project.title = "Renamed Title";
		expect(computeEditFingerprint(docSameEdit)).toBe(fpA);

		const docChangedTrim = buildEditedDoc();
		docChangedTrim.timeline.trimRanges[0].endSec = 7.5;
		expect(computeEditFingerprint(docChangedTrim)).not.toBe(fpA);

		// Caption proofreading changes editFingerprint while keeping sourceMediaFingerprint stable
		const docProofread = buildEditedDoc();
		docProofread.transcripts.push({
			assetId: "asset-1",
			language: "zh",
			words: [],
			segments: [
				{ id: "seg-1", kind: "speech", startSec: 2, endSec: 4, text: "校准后的字幕", wordIds: [] },
			],
		});
		expect(computeEditFingerprint(docProofread)).not.toBe(fpA);
		expect(computeSourceMediaFingerprint(docProofread)).toBe(computeSourceMediaFingerprint(docA));

		// Swapping to a new video asset changes sourceMediaFingerprint
		const docNewVideo = buildEditedDoc();
		docNewVideo.assets[0].id = "asset-2";
		docNewVideo.assets[0].originalPath = "/tmp/other-video.mp4";
		docNewVideo.timeline.clips[0].assetId = "asset-2";
		expect(computeSourceMediaFingerprint(docNewVideo)).not.toBe(
			computeSourceMediaFingerprint(docA),
		);
	});

	it("builds director prompt enforcing read-only input/ isolation and real-time output/scene.html target", () => {
		const prompt = buildVfxDirectorPrompt({
			workspaceDir: "/tmp/vfx-ws/proj-1",
			userPrompt: "做成苹果发布会质感",
			baseCut: {
				filePath: "/tmp/vfx-ws/proj-1/input/base-cut.mp4",
				editFingerprint: "abc123",
				bakedAt: "2026-12-18T00:00:00Z",
				durationSec: 10,
				width: 1920,
				height: 1080,
				fps: 30,
				hasAudio: true,
				fileSizeBytes: 1024 * 1024,
			},
			hasExistingOutput: false,
			isContinuation: false,
		});

		expect(prompt).toContain("STRICTLY READ-ONLY");
		expect(prompt).toContain("input/base-cut.mp4");
		expect(prompt).toContain("output/scene.html");
		expect(prompt).toContain("input/snap.mjs");
		expect(prompt).toContain("DO NOT re-encode");
		expect(prompt).toContain("做成苹果发布会质感");
	});

	it("builds pure freeform prompt with zero aesthetic restrictions while keeping technical contract", () => {
		const prompt = buildVfxDirectorPrompt({
			workspaceDir: "/tmp/vfx-ws/proj-1",
			userPrompt: "",
			baseCut: {
				filePath: "/tmp/vfx-ws/proj-1/input/base-cut.mp4",
				editFingerprint: "abc123",
				bakedAt: "2026-12-18T00:00:00Z",
				durationSec: 10,
				width: 1920,
				height: 1080,
				fps: 30,
				hasAudio: true,
				fileSizeBytes: 1024 * 1024,
			},
			hasExistingOutput: false,
			isContinuation: false,
			freeformMode: true,
		});

		expect(prompt).toContain("Technical Contract Only");
		expect(prompt).toContain("no style templates or aesthetic restrictions");
		expect(prompt).toContain("input/snap.mjs");
		expect(prompt).not.toContain("Apple Keynote");
		expect(prompt).not.toContain("anti-slop");
	});
});
