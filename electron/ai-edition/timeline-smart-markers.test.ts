import { describe, expect, it, vi } from "vitest";
import type { SmartMarkerInput } from "../../src/lib/ai-edition/timeline/smart-markers";
import {
	analyzeSmartMarkers,
	parseDuplicatePassReply,
	parseSilencePassReply,
} from "./timeline-smart-markers";

const complete = vi.hoisted(() => vi.fn());
vi.mock("./codex-agent", () => ({ runCodexTextCompletion: complete }));

const input: SmartMarkerInput = {
	assetId: "a",
	clipId: "clip",
	sourceStartSec: 2,
	sourceEndSec: 8,
	transcriptFingerprint: "f",
	speech: [
		{ id: "1", startSec: 2, endSec: 3, text: "I am go" },
		{ id: "2", startSec: 5, endSec: 6, text: "I am going" },
		{ id: "3", startSec: 7, endSec: 8, text: "I am going home" },
	],
	silences: [
		{
			id: "g",
			startSec: 3,
			endSec: 5,
			prevText: "I am go",
			nextText: "I am going",
			durationSec: 2,
		},
	],
};
const duplicate = { startIndex: 0, endIndex: 1, keptIndex: 2, reason: "retake" };
function reply(silences: unknown[], duplicates: unknown[] = []) {
	return JSON.stringify({ silences, duplicates });
}
describe("smart marker analysis", () => {
	it("clamps each side and derives cuts from original candidate times", () => {
		expect(
			parseSilencePassReply(
				reply([{ id: "g", keep: true, padStartSec: -1, padEndSec: 1, startSec: 1 }]),
				input,
			),
		).toMatchObject([
			{ kind: "silence", cutStartSec: 3, cutEndSec: 4.5, padStartSec: 0, padEndSec: 0.5 },
		]);
	});
	it("respects intentional pauses and rejects short residual cuts", () => {
		expect(parseSilencePassReply(reply([{ id: "g", keep: false }]), input)).toEqual([]);
		expect(
			parseSilencePassReply(reply([{ id: "g", keep: true, padStartSec: 0.3, padEndSec: 0.2 }]), {
				...input,
				silences: [{ ...input.silences[0], endSec: 3.7 }],
			}),
		).toEqual([]);
	});
	it("rejects unreadable replies, tolerates fenced JSON and skips missing decisions", () => {
		for (const raw of ["oops", "[]", "{}"])
			expect(() => parseSilencePassReply(raw, input)).toThrow();
		expect(
			parseSilencePassReply(
				"```json\n" + reply([null, { id: "unknown", keep: false }]) + "\n```",
				input,
			),
		).toEqual([]);
	});
	it("requires valid speech boundaries and a later retained match", () => {
		expect(
			parseDuplicatePassReply(
				reply(
					[],
					[
						null,
						duplicate,
						{ ...duplicate, keptIndex: 3 },
						{ ...duplicate, keptIndex: 1 },
						{ ...duplicate, keptIndex: 0 },
						{ ...duplicate, keptIndex: undefined },
						{ ...duplicate, keptIndex: 1.5 },
						{ ...duplicate, startIndex: 2 },
						{ ...duplicate, startIndex: -1 },
					],
				),
				input,
			),
		).toMatchObject([
			{
				kind: "duplicate",
				clipId: "clip",
				cutStartSec: 2,
				cutEndSec: 6,
				matchedText: "I am going home",
			},
		]);
	});
	it("runs duplicate detection first, absorbs internal & trailing pauses, and skips covered silences", async () => {
		complete.mockResolvedValueOnce(
			JSON.stringify({
				duplicates: [
					{ startIndex: 0, endIndex: 1, keptIndex: 2, reason: "retake" },
					{ startIndex: 0, endIndex: 1, keptIndex: 2, reason: "retake" },
				],
			}),
		);
		const result = await analyzeSmartMarkers({
			inputs: [input],
			provider: "codex-cli",
			model: "m",
			apiKey: "",
			executablePath: "codex",
		});
		// Silence [3..5] is inside the duplicate span [2..7], so Stage 2 makes zero silence calls.
		expect(complete).toHaveBeenCalledTimes(1);
		expect(complete).toHaveBeenCalledWith(
			expect.objectContaining({
				binaryPath: "codex",
				userPrompt:
					"[0] 2.00-3.00: I am go\n  (pause 2.00s)\n[1] 5.00-6.00: I am going\n  (pause 1.00s)\n[2] 7.00-8.00: I am going home",
			}),
		);
		expect(result.markers).toMatchObject([
			{
				kind: "duplicate",
				status: "active",
				startSec: 2,
				endSec: 7,
				cutStartSec: 2,
				cutEndSec: 6.85,
				padEndSec: 0.15,
				transcriptFingerprint: "f",
			},
		]);
	});
	it("parses numbered duplicate pass and merges adjacent fragmented stumble spans with trailing pause", async () => {
		const stumbleInput: SmartMarkerInput = {
			assetId: "a",
			clipId: "clip",
			sourceStartSec: 0,
			sourceEndSec: 12,
			transcriptFingerprint: "f",
			silences: [],
			speech: [
				{ id: "s1", startSec: 0.5, endSec: 0.9, text: "1" },
				{ id: "s2", startSec: 1.2, endSec: 2.0, text: "123678" },
				{ id: "s3", startSec: 2.3, endSec: 2.9, text: "123" },
				{ id: "s4", startSec: 3.1, endSec: 3.7, text: "456" },
				{ id: "s5", startSec: 4.0, endSec: 4.5, text: "78" },
				{ id: "s6", startSec: 5.0, endSec: 6.2, text: "1234" },
				{ id: "s7", startSec: 6.2, endSec: 7.5, text: "56789" },
			],
		};
		const parsed = parseDuplicatePassReply(
			JSON.stringify({
				duplicates: [{ startIndex: 0, endIndex: 4, keptIndex: 5, reason: "口误残缺重录" }],
			}),
			stumbleInput,
		);
		expect(parsed).toMatchObject([
			{ kind: "duplicate", startSec: 0.5, endSec: 4.5, matchedText: "1234 56789" },
		]);

		// Even if LLM emits two adjacent sub-ranges [0..1] and [2..4], consolidate merges them
		// and absorbs the 0.5s trailing pause into [0.5..5.0] with a 0.125s lead-in breath.
		complete.mockResolvedValueOnce(
			JSON.stringify({
				duplicates: [
					{ startIndex: 0, endIndex: 1, keptIndex: 5, reason: "口误" },
					{ startIndex: 2, endIndex: 4, keptIndex: 5, reason: "残缺重录" },
				],
			}),
		);
		const merged = await analyzeSmartMarkers({
			inputs: [stumbleInput],
			provider: "codex-cli",
			model: "m",
			apiKey: "",
		});
		expect(merged.markers).toMatchObject([
			{ kind: "duplicate", startSec: 0.5, endSec: 5, cutStartSec: 0.5, cutEndSec: 4.875 },
		]);
	});
	it("zeroes shared boundary padding when a silence marker touches a duplicate marker", async () => {
		const adjacentInput: SmartMarkerInput = {
			assetId: "a",
			clipId: "clip",
			sourceStartSec: 0,
			sourceEndSec: 12,
			transcriptFingerprint: "f",
			speech: [
				{ id: "s0", startSec: 0, endSec: 2, text: "intro" },
				{ id: "s1", startSec: 5, endSec: 7, text: "bad take" },
				{ id: "s2", startSec: 7.1, endSec: 10, text: "good take" },
			],
			silences: [
				{
					id: "g0",
					startSec: 2,
					endSec: 5,
					durationSec: 3,
					prevText: "intro",
					nextText: "bad take",
				},
			],
		};
		complete
			.mockResolvedValueOnce(
				JSON.stringify({
					duplicates: [{ startIndex: 1, endIndex: 1, keptIndex: 2, reason: "重录" }],
				}),
			)
			.mockResolvedValueOnce(
				JSON.stringify({
					silences: [{ id: "g0", keep: true, padStartSec: 0.2, padEndSec: 0.2, reason: "长静音" }],
				}),
			);
		const res = await analyzeSmartMarkers({
			inputs: [adjacentInput],
			provider: "codex-cli",
			model: "m",
			apiKey: "",
		});
		expect(res.markers).toMatchObject([
			{ kind: "silence", startSec: 2, endSec: 5, cutStartSec: 2.2, cutEndSec: 5, padEndSec: 0 },
			{ kind: "duplicate", startSec: 5, endSec: 7, cutStartSec: 5, cutEndSec: 7, padStartSec: 0 },
		]);
	});
	it("extracts JSON wrapped in prose and uses exact source timestamps", () => {
		const fractionalInput: SmartMarkerInput = {
			...input,
			sourceStartSec: 2.04,
			sourceEndSec: 8.12,
			speech: [
				{ id: "1", startSec: 2.044, endSec: 3.123, text: "I am go" },
				{ id: "2", startSec: 5.012, endSec: 6.038, text: "I am going" },
				{ id: "3", startSec: 7.001, endSec: 8.119, text: "I am going home" },
			],
		};
		const wrapped = "Here is the analysis:\n" + reply([], [duplicate]) + "\nDone.";
		expect(parseDuplicatePassReply(wrapped, fractionalInput)).toMatchObject([
			{
				kind: "duplicate",
				startSec: 2.044,
				endSec: 6.038,
				cutStartSec: 2.044,
				cutEndSec: 6.038,
				matchedText: "I am going home",
			},
		]);
	});
});

const invoke = vi.hoisted(() => vi.fn());
vi.mock("./deep-agent/chat-model", () => ({
	createOpenScreenChatModel: async () => ({ invoke }),
	messageContentToText: (content: string) => content,
}));

it("looks ahead across HTTP batches without duplicating decisions", async () => {
	const speech = [
		...Array.from({ length: 102 }, (_, i) => ({
			id: String(i + 10),
			text: "context",
			startSec: i / 60,
			endSec: (i + 1) / 60,
		})),
		...input.speech,
	];
	invoke
		// Stage 1 duplicate pass (2 batches for 105 speech rows) — silence [3..5] is covered so Stage 2 is skipped.
		.mockResolvedValueOnce({ content: JSON.stringify({ duplicates: [] }) })
		.mockResolvedValueOnce({
			content: JSON.stringify({
				duplicates: [{ startIndex: 22, endIndex: 23, keptIndex: 24, reason: "retake" }],
			}),
		});
	const result = await analyzeSmartMarkers({
		inputs: [{ ...input, sourceStartSec: 0, speech }],
		provider: "openai",
		model: "m",
		apiKey: "test",
	});
	expect(invoke).toHaveBeenCalledTimes(2);
	expect(result.markers).toMatchObject([{ kind: "duplicate", matchedText: "I am going home" }]);
});

it("protects the retained take when a later batch suggests cutting it", async () => {
	const speech = [
		...Array.from({ length: 102 }, (_, i) => ({
			id: String(i + 10),
			text: "context",
			startSec: i / 60,
			endSec: (i + 1) / 60,
		})),
		...input.speech,
	];
	complete
		.mockResolvedValueOnce(
			JSON.stringify({
				duplicates: [{ startIndex: 102, endIndex: 102, keptIndex: 103, reason: "retake" }],
			}),
		)
		.mockResolvedValueOnce(
			JSON.stringify({
				duplicates: [{ startIndex: 23, endIndex: 23, keptIndex: 24, reason: "retake" }],
			}),
		);
	const result = await analyzeSmartMarkers({
		inputs: [{ ...input, sourceStartSec: 0, speech }],
		provider: "codex-cli",
		model: "m",
		apiKey: "",
	});
	expect(result.markers).toMatchObject([
		{ kind: "duplicate", startSec: 2, endSec: 5, matchedText: "I am going" },
	]);
});

it("terminates on timeout even if a provider ignores cancellation", async () => {
	const controller = new AbortController();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
	try {
		complete.mockImplementationOnce(async () => {
			controller.abort(new Error("timed out"));
			return new Promise(() => undefined);
		});
		await expect(
			analyzeSmartMarkers({ inputs: [input], provider: "codex-cli", model: "m", apiKey: "" }),
		).rejects.toThrow("timed out");
	} finally {
		timeout.mockRestore();
	}
});
