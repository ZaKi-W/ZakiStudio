import { describe, expect, it } from "vitest";
import { assetSchema, createEmptyDocument, documentSchema } from "../schema";
import { attachPortraitMatte, portraitSource } from "./source";

const asset = assetSchema.parse({
	id: "a",
	kind: "video",
	label: "Camera",
	originalPath: "/take.webm",
});
const doc = { ...createEmptyDocument({ projectId: "project", title: "Take" }), assets: [asset] };
const result = {
	jobId: null,
	mattePath: "/mask.mp4",
	matteKey: "key",
	cached: true,
	engine: "apple-vision" as const,
};

describe("portrait source", () => {
	it("round-trips the primary matte without creating a PiP track", () => {
		const target = portraitSource(asset, true);
		if (!target) throw new Error("missing camera-only source");
		expect(target.sourcePath).toBe(asset.originalPath);
		const latest = { ...doc, legacyEditor: { portraitMode: "blur" } };
		const saved = documentSchema.parse(attachPortraitMatte(latest, target, result));
		expect(saved.legacyEditor).toEqual(latest.legacyEditor);
		expect(saved.assets[0].cameraTrack).toBeNull();
		expect(portraitSource(saved.assets[0], true)?.mattePath).toBe(result.mattePath);
		expect(portraitSource(saved.assets[0], false)).toBeNull();
		const relinked = { ...saved.assets[0], originalPath: "/other.webm" };
		expect(portraitSource(relinked, true)?.mattePath).toBeUndefined();
		expect(attachPortraitMatte({ ...doc, assets: [relinked] }, target, result)).toBeNull();
	});
	it("keeps separate webcam mattes on the camera track", () => {
		const pip = assetSchema.parse({
			...asset,
			cameraTrack: { sourcePath: "/pip.mp4", offsetMs: 250 },
		});
		const target = portraitSource(pip, false);
		if (!target) throw new Error("missing webcam");
		const next = attachPortraitMatte({ ...doc, assets: [pip] }, target, result);
		expect(next?.assets[0].cameraTrack).toMatchObject({
			sourcePath: "/pip.mp4",
			offsetMs: 250,
			mattePath: result.mattePath,
		});
		expect(next?.assets[0].mainMatte).toBeUndefined();
	});
});
