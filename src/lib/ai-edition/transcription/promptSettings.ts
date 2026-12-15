// Local storage + prompt builder for Whisper STT initial_prompt guidance.
// Guides Whisper toward Simplified Chinese + proper punctuation and accurate
// spelling of the user's frequently used technical / brand vocabulary.

export const STT_VOCABULARY_STORAGE_KEY = "zakistudio.stt.vocabulary.v1";

export const DEFAULT_STT_VOCABULARY =
	"ZakiStudio, Codex, ChatGPT, Claude, Gemini, Remotion, OpenAI, React, TypeScript, Electron, Figma, MCP, API, AI, UI";

const BASE_SIMPLIFIED_ZH_PROMPT =
	"以下是普通话简体中文视频字幕，请使用规范的简体中文和标点符号，并准确保留英文专有名词。";

const MAX_PROMPT_CHARS = 360;

export function readSttVocabulary(): string {
	try {
		const saved = globalThis.localStorage?.getItem(STT_VOCABULARY_STORAGE_KEY);
		return typeof saved === "string" ? saved : DEFAULT_STT_VOCABULARY;
	} catch {
		return DEFAULT_STT_VOCABULARY;
	}
}

export function writeSttVocabulary(vocabulary: string): void {
	try {
		globalThis.localStorage?.setItem(STT_VOCABULARY_STORAGE_KEY, vocabulary);
	} catch {
		// Ignore storage errors in restricted environments.
	}
}

/**
 * Builds the `prompt` (`initial_prompt`) string forwarded to whisper.cpp.
 * Normalizes separators and caps length so it stays well within Whisper's
 * ~224-token prompt window.
 */
export function buildWhisperPrompt(
	vocabulary: string = readSttVocabulary(),
	language?: string,
): string {
	const terms = vocabulary
		.split(/[,，、\n;；]+/)
		.map((item) => item.trim())
		.filter(Boolean);
	const uniqueTerms = Array.from(new Set(terms));
	// Auto-detection and non-Chinese audio should receive vocabulary only.
	if (!/^zh(?:[-_](?:CN|Hans|SG))?$/i.test(language ?? "")) {
		return uniqueTerms.join(", ").slice(0, MAX_PROMPT_CHARS);
	}
	if (uniqueTerms.length === 0) return BASE_SIMPLIFIED_ZH_PROMPT;
	const combined = `${BASE_SIMPLIFIED_ZH_PROMPT} 常用词汇：${uniqueTerms.join("、")}。`;
	return combined.length <= MAX_PROMPT_CHARS ? combined : combined.slice(0, MAX_PROMPT_CHARS);
}
