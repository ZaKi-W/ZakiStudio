import { describe, expect, it } from "vitest";
import { buildWhisperPrompt, DEFAULT_STT_VOCABULARY } from "./promptSettings";

describe("buildWhisperPrompt", () => {
	it("includes Simplified Chinese guidance and deduplicated vocabulary terms", () => {
		const prompt = buildWhisperPrompt("ZakiStudio, Codex，ZakiStudio\nRemotion", "zh");
		expect(prompt).toContain("简体中文");
		expect(prompt).toContain("ZakiStudio、Codex、Remotion");
		expect(prompt.match(/ZakiStudio/g)).toHaveLength(1);
	});

	it.each([undefined, "auto", "en", "fr", "zh-TW"])("keeps %s prompts neutral", (language) => {
		expect(buildWhisperPrompt("Codex, React", language)).toBe("Codex, React");
		expect(buildWhisperPrompt("", language)).toBe("");
	});

	it("builds a bounded default prompt within Whisper token limits", () => {
		const prompt = buildWhisperPrompt(DEFAULT_STT_VOCABULARY);
		expect(prompt.length).toBeLessThanOrEqual(360);
		expect(prompt).toContain("Codex");
	});
});
