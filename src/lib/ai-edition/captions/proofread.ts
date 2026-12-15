import type { AxcutDocument, AxcutTranscript, AxcutTranscriptSegment, AxcutWord } from "../schema";
import { captionTranslationUnits, getCaptionTranslations } from "./translations";

export interface ApplyProofreadResult {
	document: AxcutDocument;
	changedCount: number;
}

function chunkSpeechWeight(text: string): number {
	const stripped = text.replace(/[\s,，.。!?！？、;；:：'"“”‘’()（）[\]【】\-—…]/g, "");
	return Math.max(1, stripped.length);
}

function buildWordsForSegment(
	segId: string,
	text: string,
	startSec: number,
	endSec: number,
): { words: AxcutWord[]; wordIds: string[] } {
	const tokens = text.split(/\s+/).filter(Boolean);
	const wordDuration = tokens.length > 0 ? (endSec - startSec) / tokens.length : 0;
	const words: AxcutWord[] = [];
	const wordIds: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const wordId = `${segId}_pw_${i + 1}`;
		const wStart = startSec + i * wordDuration;
		const wEnd = i === tokens.length - 1 ? endSec : wStart + wordDuration;
		words.push({
			id: wordId,
			segmentId: segId,
			startSec: wStart,
			endSec: wEnd,
			text: tokens[i],
		});
		wordIds.push(wordId);
	}
	return { words, wordIds };
}

function applyCorrectionsToTranscript(
	transcript: AxcutTranscript,
	corrections: Record<string, string>,
	source?: AxcutTranscript,
): { transcript: AxcutTranscript; changedCount: number; changedIds: Set<string> } {
	const originalSegments = source && new Map(source.segments.map((s) => [s.id, s]));
	let changedCount = 0;
	const changedIds = new Set<string>();
	const existingWordsBySeg = new Map<string, AxcutWord[]>();
	for (const word of transcript.words) {
		const list = existingWordsBySeg.get(word.segmentId);
		if (list) list.push(word);
		else existingWordsBySeg.set(word.segmentId, [word]);
	}

	const usedIds = new Set(transcript.segments.map((s) => s.id));
	const allocateSplitId = (baseId: string, index: number): string => {
		let candidate = `${baseId}_s${index + 1}`;
		let suffix = index + 1;
		while (usedIds.has(candidate)) {
			suffix += 1;
			candidate = `${baseId}_s${suffix}`;
		}
		usedIds.add(candidate);
		return candidate;
	};

	const nextSegments: AxcutTranscriptSegment[] = [];
	const nextWords: AxcutWord[] = [];

	for (const seg of transcript.segments) {
		const original = originalSegments?.get(seg.id);
		const stale =
			originalSegments &&
			(!original ||
				original.text !== seg.text ||
				original.startSec !== seg.startSec ||
				original.endSec !== seg.endSec);
		const candidate = stale ? undefined : corrections[seg.id];
		const trimmed = typeof candidate === "string" ? candidate.trim() : "";
		if (!trimmed || trimmed === seg.text.trim()) {
			nextSegments.push(seg);
			const kept = existingWordsBySeg.get(seg.id);
			if (kept) nextWords.push(...kept);
			continue;
		}

		const chunks = trimmed
			.split(/\r?\n+/)
			.map((line) => line.trim())
			.filter(Boolean);

		if (chunks.length === 0) {
			nextSegments.push(seg);
			const kept = existingWordsBySeg.get(seg.id);
			if (kept) nextWords.push(...kept);
			continue;
		}

		changedCount += 1;
		changedIds.add(seg.id);

		if (chunks.length === 1) {
			const { words, wordIds } = buildWordsForSegment(seg.id, chunks[0], seg.startSec, seg.endSec);
			nextWords.push(...words);
			nextSegments.push({
				...seg,
				text: chunks[0],
				wordIds,
			});
			continue;
		}

		// Multi-chunk smart split: distribute [seg.startSec, seg.endSec] proportionally
		// by spoken character weight so each shorter screen keeps accurate timing.
		const weights = chunks.map(chunkSpeechWeight);
		const totalWeight = weights.reduce((sum, w) => sum + w, 0);
		const totalDur = Math.max(0.05, seg.endSec - seg.startSec);
		let cursor = seg.startSec;

		for (let i = 0; i < chunks.length; i++) {
			const segId = i === 0 ? seg.id : allocateSplitId(seg.id, i);
			const subStart = cursor;
			const subEnd =
				i === chunks.length - 1 ? seg.endSec : subStart + (totalDur * weights[i]) / totalWeight;
			cursor = subEnd;

			const { words, wordIds } = buildWordsForSegment(segId, chunks[i], subStart, subEnd);
			nextWords.push(...words);
			nextSegments.push({
				...seg,
				id: segId,
				startSec: subStart,
				endSec: Math.max(subStart + 0.01, subEnd),
				text: chunks[i],
				wordIds,
			});
		}
	}

	if (changedCount === 0) {
		return { transcript, changedCount: 0, changedIds };
	}

	return {
		transcript: {
			...transcript,
			segments: nextSegments,
			words: nextWords,
		},
		changedCount,
		changedIds,
	};
}

function invalidateTranslationsForSegments(
	document: AxcutDocument,
	assetId: string,
	changedIds: Set<string>,
): AxcutDocument["legacyEditor"] {
	if (changedIds.size === 0) return document.legacyEditor;
	const existing = getCaptionTranslations(document);
	const languages = Object.keys(existing);
	if (languages.length === 0) return document.legacyEditor;

	const invalidKeys = new Set(changedIds);
	const original = document.transcripts.find((t) => t.assetId === assetId);
	if (original) {
		for (const unit of captionTranslationUnits(original)) {
			if (unit.segmentIds.some((id) => changedIds.has(id))) invalidKeys.add(unit.id);
		}
	}

	let mutated = false;
	const nextTranslations = { ...existing };

	for (const lang of languages) {
		const entry = existing[lang];
		const assetMap = entry.byAsset[assetId];
		if (!assetMap) continue;
		const nextAssetMap: Record<string, string> = {};
		let langChanged = false;
		for (const [key, value] of Object.entries(assetMap)) {
			if (invalidKeys.has(key)) {
				langChanged = true;
			} else {
				nextAssetMap[key] = value;
			}
		}
		if (langChanged) {
			mutated = true;
			nextTranslations[lang] = {
				...entry,
				byAsset: {
					...entry.byAsset,
					[assetId]: nextAssetMap,
				},
			};
		}
	}

	if (!mutated) return document.legacyEditor;
	const legacy =
		typeof document.legacyEditor === "object" &&
		document.legacyEditor !== null &&
		!Array.isArray(document.legacyEditor)
			? (document.legacyEditor as Record<string, unknown>)
			: {};
	return {
		...legacy,
		captionTranslations: nextTranslations,
	};
}

/**
 * Applies AI proofreading corrections (including `\n`-delimited smart splits) to
 * a single asset's transcript in `document`, preserving timing alignment,
 * keeping `words` in sync, and clearing stale cached translations for modified
 * segments.
 */
export function applyProofreadCorrections(
	document: AxcutDocument,
	assetId: string,
	corrections: Record<string, string>,
	source?: AxcutTranscript,
): ApplyProofreadResult {
	let totalChanged = 0;
	const allChangedIds = new Set<string>();
	let updatedTranscript: AxcutTranscript | null = null;

	const nextTranscripts = document.transcripts.map((t) => {
		if (t.assetId !== assetId) return t;
		const res = applyCorrectionsToTranscript(t, corrections, source);
		totalChanged += res.changedCount;
		for (const id of res.changedIds) allChangedIds.add(id);
		updatedTranscript = res.transcript;
		return res.transcript;
	});

	if (totalChanged === 0) {
		return { document, changedCount: 0 };
	}

	const nextPrimaryTranscript =
		document.transcript && document.transcript.assetId === assetId && updatedTranscript
			? updatedTranscript
			: document.transcript;

	return {
		document: {
			...document,
			transcript: nextPrimaryTranscript,
			transcripts: nextTranscripts,
			legacyEditor: invalidateTranslationsForSegments(document, assetId, allChangedIds),
		},
		changedCount: totalChanged,
	};
}
