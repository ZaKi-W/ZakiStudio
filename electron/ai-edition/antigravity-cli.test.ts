import { describe, expect, it } from "vitest";
import { extractZakiStudioToolActions } from "./antigravity-agent";
import {
	parseAntigravityModelsOutput,
	parseAntigravityStreamLine,
	resolveAntigravityModelAndEffort,
} from "./antigravity-cli";
import { buildAntigravitySpawnEnv, findAntigravityBinary } from "./antigravity-discovery";

describe("antigravity-discovery", () => {
	it("resolves customPath strictly without falling back", async () => {
		const found = await findAntigravityBinary({
			customPath: "/custom/bin/agy",
			platform: "darwin",
			homeDir: "/Users/tester",
			checkExecutable: async (p) => p === "/custom/bin/agy",
		});
		expect(found).toBe("/custom/bin/agy");

		const missing = await findAntigravityBinary({
			customPath: "/missing/agy",
			platform: "darwin",
			homeDir: "/Users/tester",
			checkExecutable: async (p) => p === "/Users/tester/.local/bin/agy",
		});
		expect(missing).toBeNull();
	});

	it("discovers agy in ~/.local/bin on macOS/Linux", async () => {
		const found = await findAntigravityBinary({
			platform: "darwin",
			env: { PATH: "/usr/bin" },
			homeDir: "/Users/tester",
			checkExecutable: async (p) => p === "/Users/tester/.local/bin/agy",
		});
		expect(found).toBe("/Users/tester/.local/bin/agy");
	});

	it("prepends binary dir and standard tool dirs to spawn PATH", () => {
		const env = buildAntigravitySpawnEnv(
			"/Users/tester/.local/bin/agy",
			{ PATH: "/usr/bin" },
			"darwin",
			"/Users/tester",
		);
		expect(env.PATH?.split(":")).toEqual([
			"/Users/tester/.local/bin",
			"/opt/homebrew/bin",
			"/usr/local/bin",
			"/usr/bin",
		]);
	});
});

describe("antigravity-cli parsers", () => {
	it("parses agy models output with spinner carriage returns and ANSI codes", () => {
		const sample = [
			"\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high            Gemini 4 Neon (High)",
			"gemini-4-neon-medium\tGemini 4 Neon (Medium)",
			"\x1b[32mclaude-opus-5-5-medium\x1b[0m\tClaude Opus 5.5 (Medium)",
		].join("\n");

		const models = parseAntigravityModelsOutput(sample);
		expect(models).toEqual([
			{ id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
			{ id: "gemini-4-neon-medium", displayName: "Gemini 4 Neon (Medium)" },
			{ id: "claude-opus-5-5-medium", displayName: "Claude Opus 5.5 (Medium)" },
		]);
	});

	it("parses stream-json init, text, thinking, tool, and result events", () => {
		expect(
			parseAntigravityStreamLine(
				JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model: "m" } }),
			),
		).toEqual({ kind: "init", conversationId: "conv-1" });

		expect(
			parseAntigravityStreamLine(
				JSON.stringify({
					event: "step_update",
					step_update: {
						conversation_id: "conv-1",
						step_index: 1,
						state: "RUNNING",
						step_type: "agent_response",
						text_delta: "Hello",
					},
				}),
			),
		).toEqual({ kind: "text", conversationId: "conv-1", delta: "Hello", stepIndex: 1 });

		expect(
			parseAntigravityStreamLine(
				JSON.stringify({
					event: "step_update",
					step_update: {
						conversation_id: "conv-1",
						step_index: 2,
						state: "RUNNING",
						step_type: "run_command",
						command: "ffmpeg -version",
					},
				}),
			),
		).toMatchObject({ kind: "tool_start", toolName: "run_command", stepIndex: 2 });

		expect(
			parseAntigravityStreamLine(
				JSON.stringify({
					event: "result",
					result: { conversation_id: "conv-1", status: "SUCCESS", response: "Done!" },
				}),
			),
		).toEqual({
			kind: "result",
			conversationId: "conv-1",
			status: "SUCCESS",
			response: "Done!",
		});
	});
	it("rewrites suffixed model ids instead of passing conflicting --effort flags", () => {
		expect(resolveAntigravityModelAndEffort("gemini-4-neon-medium", "low")).toEqual({
			model: "gemini-4-neon-low",
			effort: undefined,
		});
		expect(resolveAntigravityModelAndEffort("gemini-4-neon-high", undefined)).toEqual({
			model: "gemini-4-neon-high",
			effort: undefined,
		});
		expect(resolveAntigravityModelAndEffort("gemini-pro-orchestrator-neon", "low")).toEqual({
			model: "gemini-pro-orchestrator-neon",
			effort: "low",
		});
	});
});

describe("extractZakiStudioToolActions", () => {
	it("extracts valid tool blocks and strips them from conversational output", () => {
		const raw = [
			"我已经帮你添加了缩放镜头。",
			"```zakistudio-tools",
			'[{"tool":"addZoom","args":{"startSec":1,"endSec":4,"depth":3}}]',
			"```",
		].join("\n");

		const parsed = extractZakiStudioToolActions(raw);
		expect(parsed.cleanedText).toBe("我已经帮你添加了缩放镜头。");
		expect(parsed.actions).toEqual([
			{ tool: "addZoom", args: { startSec: 1, endSec: 4, depth: 3 } },
		]);
	});
});
