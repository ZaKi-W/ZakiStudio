import { describe, expect, it } from "vitest";
import { createEmptyDocument } from "../../src/lib/ai-edition/schema";
import { buildCodexDynamicTools, buildCodexTurnPrompt, invokeCodexAgent } from "./codex-agent";
import { listCodexModels, probeCodexStatus } from "./codex-app-server";

describe("buildCodexDynamicTools", () => {
	it("exports all 27 ZakiStudio document tools with valid JSON Schema objects", () => {
		const tools = buildCodexDynamicTools();
		expect(tools).toHaveLength(27);
		const names = tools.map((t) => t.name);
		expect(names).toContain("getCurrentDocument");
		expect(names).toContain("getTranscript");
		expect(names).toContain("getCursorTrack");
		expect(names).toContain("inspectVideoFrames");
		expect(names).toContain("addTilt3D");
		expect(names).toContain("setVideoStyle");
		expect(names).toContain("addTrims");
		expect(names).toContain("addZoom");
		expect(names).toContain("addMotionGraphic");
		expect(names).toContain("addMotionGraphics");
		expect(names).toContain("setMotionGraphic");

		for (const tool of tools) {
			expect(tool.type).toBe("function");
			expect(tool.description.length).toBeGreaterThan(0);
			expect(tool.inputSchema.type).toBe("object");
			expect(tool.inputSchema.$schema).toBeUndefined();
		}
	});
});

describe("buildCodexTurnPrompt", () => {
	it("returns the raw user message when there is no prior history", () => {
		expect(
			buildCodexTurnPrompt([{ role: "user", content: "Trim silences" }], "Trim silences"),
		).toBe("Trim silences");
	});

	it("includes prior turns and avoids duplicating the current user message", () => {
		const prompt = buildCodexTurnPrompt(
			[
				{ role: "user", content: "What is on the timeline?" },
				{ role: "assistant", content: "One 30s clip." },
				{ role: "user", content: "Zoom in at 5s" },
			],
			"Zoom in at 5s",
		);
		expect(prompt).toContain("User: What is on the timeline?");
		expect(prompt).toContain("Assistant: One 30s clip.");
		expect(prompt).toContain("Current user request:\nZoom in at 5s");
		expect(prompt.match(/Zoom in at 5s/g)).toHaveLength(1);
	});
});

describe.skipIf(!process.env.CODEX_LIVE_TEST)("codex app-server live integration", () => {
	it("probes local codex login, lists models, and executes a dynamic tool call", async () => {
		const status = await probeCodexStatus(undefined, { bypassCache: true });
		expect(status.available).toBe(true);
		expect(status.connected).toBe(true);

		const models = await listCodexModels();
		expect(models.length).toBeGreaterThan(0);

		const doc = createEmptyDocument({
			projectId: "live-codex-test",
			title: "Codex Live Test Project",
		});
		const startedTools: string[] = [];
		const result = await invokeCodexAgent({
			document: doc,
			history: [],
			userMessage:
				"Call getCurrentDocument once, then reply in one short sentence with the project title.",
			sink: {
				text: () => undefined,
				thinking: () => undefined,
				toolStart: (name) => startedTools.push(name),
				toolEnd: () => undefined,
				error: () => undefined,
			},
		});

		expect(startedTools).toContain("getCurrentDocument");
		expect(result.text).toContain("Codex Live Test Project");
	}, 60_000);
});
