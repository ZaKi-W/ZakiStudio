// @vitest-environment jsdom
import { expect, it } from "vitest";
import { loadVfxStylePresets, saveVfxStylePresets } from "./vfxStylePresets";

it("adds the cursor swarm preset once to existing libraries", () => {
	const custom = { id: "custom", builtIn: false, name: "Custom", summary: "", prompt: "Keep" };
	saveVfxStylePresets([custom]);
	for (let i = 0; i < 2; i++) {
		const presets = loadVfxStylePresets();
		expect(presets).toContainEqual(custom);
		expect(presets.filter((preset) => preset.id === "cursor-swarm-canvas")).toEqual([
			expect.objectContaining({
				builtIn: true,
				prompt: expect.stringContaining("ZakiVFX.cursorSwarm.createStage"),
			}),
		]);
	}
});

it("remembers deletion after seeding and preserves unknown legacy entries", () => {
	localStorage.clear();
	const key = "zakistudio.vfx.stylePresets.v1";
	const unknown = { id: "unknown", revision: 4 };
	const existing = {
		id: "knowledge-cards",
		name: "Custom",
		summary: "Saved",
		prompt: "Keep",
		builtIn: true,
	};
	localStorage.setItem(key, JSON.stringify([unknown, existing]));
	const seeded = loadVfxStylePresets();
	expect(seeded.map((p) => p.id)).toEqual([
		"cursor-swarm-canvas",
		"metal-3d-keynote",
		"knowledge-cards",
	]);
	expect(JSON.parse(localStorage.getItem(key) ?? "[]").slice(2)).toEqual([unknown, existing]);
	saveVfxStylePresets([existing]);
	expect(loadVfxStylePresets()).toEqual([existing]);
	localStorage.clear();
});
