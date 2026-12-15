// Caption cues, derived from the transcript.
//
// Captions are a *view* over `document.transcripts` — nothing here is stored.
// The transcript owns the words and their timings (source time, per asset); the
// clips decide which of those survive and where they land on the ruler; the
// caption settings decide how many words share a line. Change any of the three
// and the cues follow on the next render, with no regeneration step and no
// stale copy to reconcile.
//
// Two coordinate systems meet here:
//   - transcript words / segments: SOURCE seconds, per asset.
//   - cues:                        VIRTUAL (timeline) ms, what the preview uses.
// The export path takes the same virtual cues and projects them back to source
// through `projectRegionsToSourceTime`, exactly like annotations, so preview and
// export cannot drift apart.

import type { AnnotationRegion } from "@/components/video-editor/types";
import {
	dedupeAdjacentCaptionRepeats,
	finalizeCaptionSegmentsForPlayback,
	groupTimedCaptionWordsIntoLines,
	splitMergedCaptionsByWordBounds,
} from "@/lib/captioning/annotationsFromCaptions";
import type { CaptionSegment } from "@/lib/captioning/transcribe";
import type { AxcutClip, AxcutDocument, AxcutTranscript } from "../schema";
import { type CaptionSettings, captionBackgroundCss, captionBandRect } from "./settings";
import {
	type CaptionTranslations,
	captionTranslationUnits,
	isPhraseLevelCjkTranscript,
} from "./translations";

/** One on-screen caption line, in whichever time base the producer documented. */
export interface CaptionCue {
	id: string;
	startMs: number;
	endMs: number;
	text: string;
	/** Optional translated line rendered beneath `text` in bilingual mode. */
	secondaryText?: string;
}

/** Captions draw above every user annotation so a blur or a sticker can't bury
 *  the subtitle. Well clear of the annotation z-range, which counts up from 1. */
export const CAPTION_Z_INDEX_BASE = 100_000;

function toCaptionSegments(transcript: AxcutTranscript): CaptionSegment[] {
	return transcript.words
		.filter((word) => word.text.trim().length > 0)
		.map((word) => ({ startSec: word.startSec, endSec: word.endSec, text: word.text }));
}

function segmentWordsAsCaptionSegments(
	transcript: AxcutTranscript,
	segmentId: string,
): CaptionSegment[] {
	const segment = transcript.segments.find((s) => s.id === segmentId);
	if (!segment) return [];
	const byId = new Map(transcript.words.map((w) => [w.id, w]));
	return segment.wordIds
		.map((id) => byId.get(id))
		.filter((w): w is NonNullable<typeof w> => w !== undefined && w.text.trim().length > 0)
		.map((w) => ({ startSec: w.startSec, endSec: w.endSec, text: w.text }));
}

/**
 * Spread a piece of text across a span as one entry per word, timed by character
 * weight. This is how translated text gets timings: a translation has its own
 * word count and word order, so the source's per-word timestamps cannot carry
 * over — but the span it was spoken in can, and does.
 */
function textAsPseudoWords(startSec: number, endSec: number, text: string): CaptionSegment[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	return splitMergedCaptionsByWordBounds([{ startSec, endSec, text: trimmed }], 1, 1);
}

/**
 * One asset's caption lines in SOURCE seconds.
 *
 * Both languages go through the SAME final step — a stream of timed single words
 * fed to `groupTimedCaptionWordsIntoLines`. That is the whole point: line layout
 * (words per line, breaking on real pauses) must not depend on which language is
 * showing. Only where the words come from differs:
 *
 *   - original:   the transcript's own word timestamps.
 *   - translated: each translation unit's text spread across the unit's span,
 *                 falling back to the original words for units not translated
 *                 yet, so a partial translation still plays.
 *
 * Grouping into units before translating also matters upstream: a Whisper
 * transcript stores one segment per word, so translating per segment would have
 * translated word by word.
 */
function splitLongCjkSegment(seg: CaptionSegment, maxChars = 18): CaptionSegment[] {
	const text = seg.text.trim();
	if (!text || text.length <= maxChars + 4) return [{ ...seg, text }];

	// Split at Chinese/English clause punctuation first so breaks stay natural.
	const rawParts = text
		.split(/(?<=[，。！？；、,.!?;])/)
		.map((p) => p.trim())
		.filter(Boolean);

	const chunks: string[] = [];
	let acc = "";
	for (const part of rawParts) {
		if (!acc) {
			acc = part;
			continue;
		}
		if (acc.length + part.length <= maxChars) {
			acc += part;
		} else {
			chunks.push(acc);
			acc = part;
		}
	}
	if (acc) chunks.push(acc);

	// Hard-wrap any remaining single chunk that had no punctuation at all.
	const finalChunks: string[] = [];
	for (const chunk of chunks) {
		if (chunk.length <= maxChars + 4) {
			finalChunks.push(chunk);
			continue;
		}
		for (let i = 0; i < chunk.length; i += maxChars) {
			finalChunks.push(chunk.slice(i, i + maxChars));
		}
	}

	if (finalChunks.length <= 1) return [{ ...seg, text }];
	const totalLen = finalChunks.reduce((sum, c) => sum + Math.max(1, c.length), 0);
	const dur = Math.max(0.05, seg.endSec - seg.startSec);
	let cursor = seg.startSec;
	return finalChunks.map((chunk, idx) => {
		const startSec = cursor;
		const endSec =
			idx === finalChunks.length - 1
				? seg.endSec
				: startSec + (dur * Math.max(1, chunk.length)) / totalLen;
		cursor = endSec;
		return { startSec, endSec, text: chunk };
	});
}

function originalLinesForAsset(
	transcript: AxcutTranscript,
	settings: CaptionSettings,
): CaptionSegment[] {
	const polish = (lines: CaptionSegment[]) =>
		finalizeCaptionSegmentsForPlayback(dedupeAdjacentCaptionRepeats(lines));

	if (isPhraseLevelCjkTranscript(transcript)) {
		const raw = transcript.segments
			.filter((s) => s.text.trim().length > 0)
			.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
			.flatMap((s) =>
				splitLongCjkSegment({ startSec: s.startSec, endSec: s.endSec, text: s.text }),
			);
		return raw.length > 0 ? polish(raw) : [];
	}

	const stream = originalWordStream(transcript);
	if (stream.length === 0) return [];
	return polish(
		groupTimedCaptionWordsIntoLines(stream, settings.minWordsPerLine, settings.maxWordsPerLine),
	);
}

export function captionLinesForAsset(
	transcript: AxcutTranscript,
	settings: CaptionSettings,
	translations: CaptionTranslations,
): CaptionSegment[] {
	const minWords = settings.minWordsPerLine;
	const maxWords = settings.maxWordsPerLine;

	// Whisper repeats a phrase across chunk boundaries often enough that raw lines
	// would stutter on screen; the dedupe + overlap trim are the same pass the old
	// caption generator ran before writing annotations, kept because the artefact
	// is in the transcript, not in how it used to be stored.
	const polish = (lines: CaptionSegment[]) =>
		finalizeCaptionSegmentsForPlayback(dedupeAdjacentCaptionRepeats(lines));

	if (settings.language === null) {
		return originalLinesForAsset(transcript, settings);
	}

	const stream = translatedWordStream(transcript, translations, settings.language);
	if (stream.length === 0) return [];
	return polish(groupTimedCaptionWordsIntoLines(stream, minWords, maxWords));
}

function originalWordStream(transcript: AxcutTranscript): CaptionSegment[] {
	const words = toCaptionSegments(transcript);
	if (words.length > 0) return words;
	// A transcript with segments but no words (hand-authored / imported) still
	// deserves captions — spread each segment's own text across its span.
	return transcript.segments.flatMap((s) => textAsPseudoWords(s.startSec, s.endSec, s.text));
}

function translatedWordStream(
	transcript: AxcutTranscript,
	translations: CaptionTranslations,
	language: string,
): CaptionSegment[] {
	const translated = translations[language]?.byAsset[transcript.assetId] ?? {};
	return captionTranslationUnits(transcript).flatMap((unit) => {
		const replacement = translated[unit.id];
		if (typeof replacement === "string" && replacement.trim()) {
			return textAsPseudoWords(unit.startSec, unit.endSec, replacement);
		}
		// Not translated yet — keep the original words, with their real timings.
		const originals = unit.segmentIds.flatMap((id) =>
			segmentWordsAsCaptionSegments(transcript, id),
		);
		return originals.length > 0
			? originals
			: textAsPseudoWords(unit.startSec, unit.endSec, unit.text);
	});
}

function translatedOnlyWordStream(
	transcript: AxcutTranscript,
	translations: CaptionTranslations,
	language: string,
): CaptionSegment[] {
	const translated = translations[language]?.byAsset[transcript.assetId] ?? {};
	return captionTranslationUnits(transcript).flatMap((unit) => {
		const replacement = translated[unit.id];
		if (typeof replacement === "string" && replacement.trim()) {
			return textAsPseudoWords(unit.startSec, unit.endSec, replacement);
		}
		return [];
	});
}

function matchSecondaryTextForSpan(
	startSec: number,
	endSec: number,
	translatedLines: readonly CaptionSegment[],
): string | undefined {
	if (translatedLines.length === 0) return undefined;
	const byMidpoint: string[] = [];
	let bestOverlap = 0;
	let bestText: string | undefined;

	for (const line of translatedLines) {
		const text = line.text.trim();
		if (!text) continue;
		const mid = (line.startSec + line.endSec) / 2;
		if (mid >= startSec && mid <= endSec) {
			byMidpoint.push(text);
		}
		const overlap = Math.min(endSec, line.endSec) - Math.max(startSec, line.startSec);
		if (overlap > bestOverlap) {
			bestOverlap = overlap;
			bestText = text;
		}
	}

	if (byMidpoint.length > 0) return byMidpoint.join(" ");
	return bestOverlap > 0 ? bestText : undefined;
}

interface AssetCaptionLine extends CaptionSegment {
	secondaryText?: string;
}

function bilingualLinesForAsset(
	transcript: AxcutTranscript,
	settings: CaptionSettings,
	translations: CaptionTranslations,
): AssetCaptionLine[] {
	const minWords = settings.minWordsPerLine;
	const maxWords = settings.maxWordsPerLine;
	const polish = (lines: CaptionSegment[]) =>
		finalizeCaptionSegmentsForPlayback(dedupeAdjacentCaptionRepeats(lines));

	const origLines = originalLinesForAsset(transcript, settings);
	if (origLines.length === 0) return [];

	const language = settings.language;
	if (!language) return origLines;

	const transStream = translatedOnlyWordStream(transcript, translations, language);
	const transLines =
		transStream.length > 0
			? polish(groupTimedCaptionWordsIntoLines(transStream, minWords, maxWords))
			: [];

	return origLines.map((line) => {
		const secondaryText = matchSecondaryTextForSpan(line.startSec, line.endSec, transLines);
		return secondaryText ? { ...line, secondaryText } : line;
	});
}

/**
 * Map a source-time span onto the ruler through the clips that play it.
 *
 * The inverse of `virtualSpanToSourceSpans` (region-ventilation): a line whose
 * source range is split across two clips — or played twice by a duplicated clip —
 * yields one timeline span per covering clip, so the caption appears wherever
 * its audio actually plays and nowhere else. A span no clip plays yields [].
 */
export function sourceSpanToTimelineSpans(
	assetId: string,
	startSec: number,
	endSec: number,
	clips: AxcutClip[],
): Array<{ startSec: number; endSec: number }> {
	const out: Array<{ startSec: number; endSec: number }> = [];
	for (const clip of clips) {
		if (clip.assetId !== assetId) continue;
		const clipSourceEnd = clip.sourceEndSec ?? Number.POSITIVE_INFINITY;
		const s = Math.max(startSec, clip.sourceStartSec);
		const e = Math.min(endSec, clipSourceEnd);
		if (e <= s) continue;
		out.push({
			startSec: clip.timelineStartSec + (s - clip.sourceStartSec),
			endSec: clip.timelineStartSec + (e - clip.sourceStartSec),
		});
	}
	return out;
}

/**
 * Strips trailing neutral punctuation (periods, commas, semicolons, colons)
 * from an on-screen caption line while preserving expressive endings (`?`, `!`,
 * `...`, `…`) and all mid-line punctuation.
 */
export function stripTrailingNeutralPunctuation(text: string): string {
	let out = text.trim();
	while (out.length > 0) {
		if (out.endsWith("...") || out.endsWith("…")) break;
		if (/[，。、；：,;:]$/.test(out)) {
			out = out.slice(0, -1).trimEnd();
			continue;
		}
		if (out.endsWith(".") && !out.endsWith("..")) {
			out = out.slice(0, -1).trimEnd();
			continue;
		}
		break;
	}
	return out;
}

/**
 * Every caption cue for the document, in VIRTUAL (timeline) ms.
 *
 * Returns [] when the layer is off — the caller doesn't need to check twice, and
 * "hidden" costs nothing to render.
 */
export function deriveCaptionCues(
	document: AxcutDocument | null | undefined,
	settings: CaptionSettings,
	translations: CaptionTranslations,
): CaptionCue[] {
	if (!document || !settings.enabled) return [];
	const clips = document.timeline.clips;
	if (clips.length === 0) return [];

	const transcripts = new Map(document.transcripts.map((t) => [t.assetId, t]));
	// A transcript is only projected once per asset even when several clips draw
	// from it (line grouping is the expensive part, clipping is cheap).
	const linesByAsset = new Map<string, AssetCaptionLine[]>();
	const cues: CaptionCue[] = [];
	let n = 0;

	const isBilingual = settings.language !== null && !settings.translationOnly;
	for (const assetId of new Set(clips.map((c) => c.assetId))) {
		const transcript = transcripts.get(assetId);
		if (!transcript) continue;
		linesByAsset.set(
			assetId,
			isBilingual
				? bilingualLinesForAsset(transcript, settings, translations)
				: captionLinesForAsset(transcript, settings, translations),
		);
	}

	for (const [assetId, lines] of linesByAsset) {
		for (const line of lines) {
			const text = stripTrailingNeutralPunctuation(line.text);
			if (!text) continue;
			const rawSecondary = line.secondaryText
				? stripTrailingNeutralPunctuation(line.secondaryText)
				: "";
			const secondaryText = rawSecondary || undefined;
			for (const span of sourceSpanToTimelineSpans(assetId, line.startSec, line.endSec, clips)) {
				const startMs = Math.round(span.startSec * 1000);
				const endMs = Math.max(Math.round(span.endSec * 1000), startMs + 1);
				cues.push({
					id: `caption-${n++}`,
					startMs,
					endMs,
					text,
					...(secondaryText ? { secondaryText } : {}),
				});
			}
		}
	}

	cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
	// Lines from one asset can't overlap, but two clips playing overlapping
	// source ranges can put two cues on the same instant. Keep the ruler honest
	// by ending the earlier one where the later begins.
	for (let i = 1; i < cues.length; i++) {
		const prev = cues[i - 1];
		const cur = cues[i];
		if (prev.endMs > cur.startMs) prev.endMs = Math.max(prev.startMs + 1, cur.startMs);
	}
	return cues;
}

/** The cue playing at `timeMs`, or null. Ties go to the one that started later,
 *  which is what "the next line has taken over" looks like. */
export function captionCueAt(cues: CaptionCue[], timeMs: number): CaptionCue | null {
	let found: CaptionCue | null = null;
	for (const cue of cues) {
		if (timeMs >= cue.startMs && timeMs < cue.endMs) found = cue;
		else if (cue.startMs > timeMs) break;
	}
	return found;
}

/**
 * Cues as text annotation regions, so the export renderer draws captions through
 * the exact same text path as annotations (wrapping, background plate,
 * alignment) instead of a second, subtly-different implementation.
 *
 * These regions are synthetic: they are never stored in the document and carry
 * no `annotationSource` marker, because they are not annotations.
 */
export function captionCuesToTextRegions(
	cues: CaptionCue[],
	settings: CaptionSettings,
): AnnotationRegion[] {
	const rect = captionBandRect(settings);
	return cues.map((cue, index) => ({
		id: cue.id,
		startMs: cue.startMs,
		endMs: cue.endMs,
		type: "text" as const,
		content: cue.secondaryText ? `${cue.text}\n${cue.secondaryText}` : cue.text,
		position: { x: rect.x, y: rect.y },
		size: { width: rect.width, height: rect.height },
		style: {
			color: settings.color,
			backgroundColor: captionBackgroundCss(settings),
			fontSize: settings.fontSize,
			fontFamily: settings.fontFamily,
			fontWeight: settings.fontWeight,
			fontStyle: "normal" as const,
			textDecoration: "none" as const,
			textAlign: settings.textAlign,
			textAnimation: "none" as const,
		},
		zIndex: CAPTION_Z_INDEX_BASE + index,
	}));
}
