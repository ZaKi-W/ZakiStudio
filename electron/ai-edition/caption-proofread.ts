// Automatic AI subtitle proofreading through the user's configured provider.
//
// Works across BOTH local Codex CLI (`codex-cli`) and every LangChain HTTP
// provider (`openai`, `anthropic`, `google`, `deepseek`, `openrouter`,
// `ollama`, etc.). Returns a sparse `segmentId -> corrected text` map of ONLY
// the segments that actually changed, so timestamps and untouched segments are
// never disturbed.

import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { runCodexTextCompletion } from "./codex-agent";
import { createOpenScreenChatModel, messageContentToText } from "./deep-agent/chat-model";

export interface CaptionProofreadSegment {
	id: string;
	text: string;
}

export interface CaptionProofreadOptions {
	segments: CaptionProofreadSegment[];
	language?: string;
	vocabulary?: string;
	provider: string;
	model: string;
	apiKey: string;
	baseUrl?: string;
	executablePath?: string;
	reasoningEffort?: string;
	batchSize?: number;
	onProgress?: (done: number, total: number) => void;
	signal?: AbortSignal;
}

export interface CaptionProofreadResult {
	success: boolean;
	/** segmentId -> corrected text (only entries that actually changed). */
	segments: Record<string, string>;
	error?: string;
}

const DEFAULT_BATCH_SIZE = 80;

const SYSTEM_PROMPT = [
	"You are an expert video subtitle proofreader fixing automatic speech recognition (ASR / Whisper) errors and optimizing subtitle pacing.",
	"You are given a JSON array of consecutive timed subtitle segments, each with an `id` and `text`, plus an optional list of preferred vocabulary / proper nouns.",
	"",
	"What to fix:",
	"- Homophones, misheard characters, and phonetic ASR mistakes based on surrounding sentence context.",
	"- Misspelled technical terms, brand names, product names, and English words (prefer the provided vocabulary list when applicable).",
	"- Mixed Traditional/Simplified Chinese drift: normalize to clean Simplified Chinese when the transcript is Simplified Chinese.",
	"- Missing or obviously broken punctuation and spacing.",
	"- Smart screen splitting for long segments: if a segment is too long for one clean subtitle screen (more than ~16 Chinese/CJK characters or more than ~10 English words), split it into short, natural single-screen lines (~8–16 CJK chars or ~5–10 English words each) by inserting `\\n` between chunks at natural clause/phrase boundaries.",
	"- Clean subtitle endings: omit trailing periods, commas, semicolons, or colons (`。`, `，`, `、`, `.`, `,`, `;`, `:`) at the end of each subtitle line; keep only expressive punctuation like `?`, `？`, `!`, `！`, or `…`.",
	"",
	"Strict rules:",
	'- Reply with JSON ONLY: an array of `{ "id": "...", "text": "..." }` objects containing ONLY the segments that need correction or splitting. If every segment is already accurate and concise, reply with `[]`. No prose, no markdown fences.',
	"- Never invent new IDs, never merge, drop, or reorder segments. To split a long segment into multiple screens, keep its original `id` and separate the chunks with `\\n` inside `text`.",
	"- Keep every word faithful to what was actually spoken at that timestamp — do NOT paraphrase, summarize, translate, or rewrite the speaker's tone.",
	"- Do NOT run shell commands or tools; answer directly with the JSON array.",
].join("\n");

function buildUserPrompt(
	segments: CaptionProofreadSegment[],
	language?: string,
	vocabulary?: string,
): string {
	const lines: string[] = [];
	if (language && language !== "auto") {
		lines.push(`Transcript language: ${language}`);
	}
	const trimmedVocab = vocabulary?.trim();
	if (trimmedVocab) {
		lines.push(`Preferred vocabulary / proper nouns: ${trimmedVocab}`);
	}
	lines.push(
		"Proofread these timed subtitle segments and return ONLY the changed entries as JSON:",
	);
	lines.push("");
	lines.push(
		JSON.stringify(
			segments.map((s) => ({ id: s.id, text: s.text })),
			null,
			0,
		),
	);
	return lines.join("\n");
}

/**
 * Extracts a JSON array of `{ id, text }` corrections from a model reply.
 * Returns `null` if the reply cannot be parsed as a JSON array at all; returns
 * `{}` if the model validly returned `[]` (no corrections needed).
 */
export function parseProofreadReply(raw: string): Record<string, string> | null {
	const trimmed = raw.trim();
	const unfenced = trimmed
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/, "")
		.trim();

	const candidates = [unfenced];
	const first = unfenced.indexOf("[");
	const last = unfenced.lastIndexOf("]");
	if (first >= 0 && last > first) candidates.push(unfenced.slice(first, last + 1));

	for (const candidate of candidates) {
		try {
			const parsed: unknown = JSON.parse(candidate);
			if (!Array.isArray(parsed)) continue;
			const out: Record<string, string> = {};
			for (const entry of parsed) {
				if (!entry || typeof entry !== "object") continue;
				const { id, text } = entry as { id?: unknown; text?: unknown };
				if (typeof id === "string" && typeof text === "string" && text.trim()) {
					out[id] = text.trim();
				}
			}
			return out;
		} catch {
			// Try the next candidate.
		}
	}
	return null;
}

export async function proofreadCaptionSegments(
	options: CaptionProofreadOptions,
): Promise<CaptionProofreadResult> {
	const segments = options.segments.filter((s) => s.text.trim().length > 0);
	if (segments.length === 0) return { success: true, segments: {} };

	const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
	const out: Record<string, string> = {};
	let done = 0;

	let invokeBatch: (userPrompt: string) => Promise<string>;
	if (options.provider === "codex-cli") {
		invokeBatch = (userPrompt) =>
			runCodexTextCompletion({
				systemPrompt: SYSTEM_PROMPT,
				userPrompt,
				model: options.model,
				reasoningEffort: options.reasoningEffort,
				binaryPath: options.executablePath,
				signal: options.signal,
			});
	} else if (options.provider === "antigravity-cli") {
		const { runAntigravityTextCompletion } = await import("./antigravity-cli");
		invokeBatch = (userPrompt) =>
			runAntigravityTextCompletion({
				systemPrompt: SYSTEM_PROMPT,
				userPrompt,
				model: options.model,
				reasoningEffort: options.reasoningEffort,
				executablePath: options.executablePath,
				signal: options.signal,
			});
	} else {
		let model: Awaited<ReturnType<typeof createOpenScreenChatModel>>;
		try {
			model = await createOpenScreenChatModel({
				provider: options.provider,
				model: options.model,
				apiKey: options.apiKey,
				baseUrl: options.baseUrl,
				reasoningEffort: options.reasoningEffort,
			});
		} catch (error) {
			return {
				success: false,
				segments: out,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		invokeBatch = async (userPrompt) => {
			const result = await model.invoke(
				[new SystemMessage(SYSTEM_PROMPT), new HumanMessage(userPrompt)],
				{ signal: options.signal },
			);
			return messageContentToText(result.content);
		};
	}

	for (let i = 0; i < segments.length; i += batchSize) {
		if (options.signal?.aborted) {
			return { success: false, segments: out, error: "Proofreading cancelled." };
		}
		const batch = segments.slice(i, i + batchSize);
		let reply = "";
		try {
			reply = await invokeBatch(buildUserPrompt(batch, options.language, options.vocabulary));
			if (!reply) {
				return {
					success: false,
					segments: out,
					error: "The model did not return a proofreading response.",
				};
			}
		} catch (error) {
			return {
				success: false,
				segments: out,
				error: error instanceof Error ? error.message : String(error),
			};
		}

		const parsed = parseProofreadReply(reply);
		if (parsed === null) {
			return {
				success: false,
				segments: out,
				error: "Could not read the model's reply as proofread segments.",
			};
		}

		// Only keep valid IDs from this batch whose text actually changed.
		for (const segment of batch) {
			const nextText = parsed[segment.id];
			if (
				typeof nextText === "string" &&
				nextText.trim() &&
				nextText.trim() !== segment.text.trim()
			) {
				out[segment.id] = nextText.trim();
			}
		}

		done += batch.length;
		options.onProgress?.(done, segments.length);
	}

	return { success: true, segments: out };
}
