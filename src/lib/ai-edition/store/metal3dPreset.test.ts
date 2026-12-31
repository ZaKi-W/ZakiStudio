// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import {
	composeVfxPrompt,
	DEFAULT_VFX_STYLE_PRESETS,
	loadVfxStylePresets,
} from "./vfxStylePresets";

beforeEach(() => localStorage.clear());

it("seeds metal-3d-keynote into legacy stores without disturbing custom presets or cursor-swarm-canvas", () => {
	const custom = {
		id: "custom-1",
		name: "自定义",
		summary: "",
		prompt: "保持极简",
		builtIn: false,
	};
	localStorage.setItem("zakistudio.vfx.stylePresets.v1", JSON.stringify([custom]));
	localStorage.setItem(
		"zakistudio.vfx.seededBuiltInIds.v1",
		JSON.stringify(["te-isometric-diorama", "cursor-swarm-canvas"]),
	);

	const loaded = loadVfxStylePresets();
	const metal = loaded.find((p) => p.id === "metal-3d-keynote");
	expect(metal).toBeDefined();
	expect(metal?.prompt).toContain("node input/metal-stage.mjs --check");
	expect(metal?.prompt).toContain("ZakiVFX.registerMediaVideo");
	expect(loaded.some((p) => p.id === "custom-1")).toBe(true);
});

it("keeps cursor-swarm-canvas and metal-3d-keynote independently runnable", () => {
	const swarm = DEFAULT_VFX_STYLE_PRESETS.find((p) => p.id === "cursor-swarm-canvas") ?? null;
	const metal = DEFAULT_VFX_STYLE_PRESETS.find((p) => p.id === "metal-3d-keynote") ?? null;
	expect(swarm).not.toBeNull();
	expect(metal).not.toBeNull();

	const swarmComposed = composeVfxPrompt(swarm, "");
	const metalComposed = composeVfxPrompt(metal, "");
	expect(swarmComposed.prompt).toContain("ZakiVFX.cursorSwarm.createStage");
	expect(swarmComposed.prompt).not.toContain("input/metal-stage.mjs");
	expect(metalComposed.prompt).toContain("input/metal-stage.mjs");
	expect(metalComposed.prompt).not.toContain("ZakiVFX.cursorSwarm.createStage");
});
