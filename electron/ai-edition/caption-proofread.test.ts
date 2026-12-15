import { describe, expect, it } from "vitest";
import { parseProofreadReply } from "./caption-proofread";

describe("parseProofreadReply", () => {
	it("parses a bare JSON array of corrections", () => {
		const parsed = parseProofreadReply(
			'[{"id":"seg_1","text":"ZakiStudio"},{"id":"seg_3","text":"ChatGPT"}]',
		);
		expect(parsed).toEqual({
			seg_1: "ZakiStudio",
			seg_3: "ChatGPT",
		});
	});

	it("accepts an empty JSON array when no corrections are needed", () => {
		expect(parseProofreadReply("[]")).toEqual({});
		expect(parseProofreadReply("```json\n[]\n```")).toEqual({});
	});

	it("extracts JSON arrays wrapped in prose or markdown code fences", () => {
		const parsed = parseProofreadReply(
			'Here are the fixes:\n```json\n[{"id":"seg_2","text":"Remotion"}]\n```',
		);
		expect(parsed).toEqual({ seg_2: "Remotion" });
	});

	it("returns null on unparseable output", () => {
		expect(parseProofreadReply("Looks great, nothing to change.")).toBeNull();
	});
});
