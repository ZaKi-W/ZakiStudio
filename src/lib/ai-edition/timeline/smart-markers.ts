import type {
	AxcutClip,
	AxcutDocument,
	AxcutTimeline,
	AxcutTrimRange,
	AxcutWord,
	SmartMarker,
} from "../schema";
import { findAssetTranscript } from "../transcription/status";
import { trimAppliesToClip, trimToTimelineSpan } from "./trim-mapping";

type Span = { startSec: number; endSec: number };
export interface SmartMarkerInput {
	assetId: string;
	clipId: string;
	sourceStartSec: number;
	sourceEndSec: number;
	transcriptFingerprint: string;
	silences: (Span & { id: string; prevText: string; nextText: string; durationSec: number })[];
	speech: (Span & { id: string; text: string })[];
}

export function transcriptFingerprint(document: AxcutDocument) {
	let hash = 2166136261;
	const ids = new Set(document.timeline.clips.map((c) => c.assetId));
	for (const id of [...ids].sort()) {
		const t = findAssetTranscript(document, id);
		if (!t) continue;
		const text = JSON.stringify([id, t.segments, t.words]);
		for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
	}
	return (hash >>> 0).toString(36);
}

export function hasStaleSmartMarkers(
	document: AxcutDocument,
	fingerprint = transcriptFingerprint(document),
) {
	return document.timeline.smartMarkers.some(
		(m) =>
			m.status === "active" && !!m.transcriptFingerprint && m.transcriptFingerprint !== fingerprint,
	);
}

function uncovered(span: Span, trims: Span[]) {
	let cursor = span.startSec;
	const pieces: Span[] = [];
	for (const t of trims) {
		if (t.startSec >= span.endSec) break;
		if (t.startSec > cursor) pieces.push({ startSec: cursor, endSec: t.startSec });
		cursor = Math.max(cursor, t.endSec);
		if (cursor >= span.endSec) break;
	}
	if (cursor < span.endSec) pieces.push({ startSec: cursor, endSec: span.endSec });
	return pieces;
}

const byStart = (a: Span, b: Span) => a.startSec - b.startSec;

export function buildSmartMarkerInputs(
	document: AxcutDocument,
	{
		minSilenceSec = 0.6,
	}: {
		minSilenceSec?: number;
	} = {},
): SmartMarkerInput[] {
	const fingerprint = transcriptFingerprint(document);
	const inputs: SmartMarkerInput[] = [];
	for (const clip of document.timeline.clips) {
		const { assetId, sourceStartSec, sourceEndSec } = clip;
		const transcript = findAssetTranscript(document, assetId);
		if (!transcript || !sourceEndSec || sourceEndSec <= sourceStartSec) continue;
		const trims = document.timeline.trimRanges
			.filter((t) => trimAppliesToClip(t, clip))
			.sort(byStart);
		const speech: SmartMarkerInput["speech"] = [];
		const silences: SmartMarkerInput["silences"] = [];
		const words = new Map<string, AxcutWord[]>();
		for (const w of transcript.words) {
			if (w.endSec <= w.startSec) continue;
			const group = words.get(w.segmentId) ?? [];
			group.push(w);
			words.set(w.segmentId, group);
		}
		const spoken: (Span & { text: string })[] = [];
		for (const s of transcript.segments) {
			if (s.kind !== "speech") continue;
			const startSec = Math.max(s.startSec, sourceStartSec);
			const endSec = Math.min(s.endSec, sourceEndSec);

			if (endSec <= startSec) continue;
			const group = words.get(s.id)?.sort(byStart);
			for (const piece of uncovered({ startSec, endSec }, trims)) {
				// Partially audible words still block silence detection. Only complete
				// words can safely supply text when a cut crosses a sentence.
				const whole = piece.startSec === s.startSec && piece.endSec === s.endSec;
				const visible = group?.filter(
					(w) => w.startSec >= piece.startSec && w.endSec <= piece.endSec,
				);
				const text =
					whole && visible?.length === group?.length
						? s.text
						: (visible?.map((w) => w.text.trim()).join(" ") ?? "");
				if (text.trim()) {
					speech.push({
						id: s.id,
						startSec: whole ? piece.startSec : (visible?.[0]?.startSec ?? piece.startSec),
						endSec: whole ? piece.endSec : (visible?.at(-1)?.endSec ?? piece.endSec),
						text,
					});
				}
				if (!group) {
					spoken.push({ ...piece, text });
					continue;
				}
				for (const w of group) {
					const startSec = Math.max(w.startSec, piece.startSec);
					const endSec = Math.min(w.endSec, piece.endSec);
					if (endSec > startSec) spoken.push({ startSec, endSec, text });
				}
			}
		}
		if (!spoken.length) continue;
		speech.sort(byStart);
		// Rely on transcript speech boundaries (matching the transcript panel's silence blocks)
		// rather than splitting gaps on low-amplitude room noise / breath / mouse clicks.
		let cursor = sourceStartSec;
		let prevText = "";
		function gap(end: number, nextText: string) {
			if (end - cursor + 1e-8 < minSilenceSec) return;
			for (const { startSec, endSec } of uncovered({ startSec: cursor, endSec: end }, trims)) {
				const durationSec = endSec - startSec;
				if (durationSec + 1e-8 >= minSilenceSec)
					silences.push({
						id: "gap-" + silences.length,
						startSec,
						endSec,
						durationSec,
						prevText,
						nextText,
					});
			}
		}
		for (const s of spoken.sort(byStart)) {
			gap(s.startSec, s.text);
			if (s.endSec >= cursor) {
				cursor = s.endSec;
				prevText = s.text;
			}
		}
		gap(sourceEndSec, "");
		inputs.push({
			assetId,
			clipId: clip.id,
			sourceStartSec,
			sourceEndSec,
			transcriptFingerprint: fingerprint,
			speech,
			silences,
		});
	}
	return inputs;
}

export function dismissSmartMarker(document: AxcutDocument, markerId: string): AxcutDocument {
	const smartMarkers = document.timeline.smartMarkers.map((m) =>
		m.id === markerId && m.status === "active" ? { ...m, status: "dismissed" as const } : m,
	);
	return { ...document, timeline: { ...document.timeline, smartMarkers } };
}

export function clipMarker(m: SmartMarker, clip: AxcutClip): SmartMarker | null {
	if (!trimAppliesToClip(m, clip) || m.assetId !== clip.assetId || clip.sourceEndSec === undefined)
		return null;
	const startSec = Math.max(m.startSec, clip.sourceStartSec);
	const endSec = Math.min(m.endSec, clip.sourceEndSec);
	const cutStartSec = Math.max(startSec, m.cutStartSec);
	const cutEndSec = Math.min(endSec, m.cutEndSec);
	if (!(cutEndSec > cutStartSec)) return null;
	return {
		...m,
		clipId: clip.id,
		startSec,
		endSec,
		cutStartSec,
		cutEndSec,
		padStartSec: cutStartSec - startSec,
		padEndSec: endSec - cutEndSec,
	};
}

/** Project both edges through the same clip. Only count time that is still playable. */
export function projectSmartMarkers(timeline: AxcutTimeline) {
	const clips = new Map(timeline.clips.map((c) => [c.id, c]));
	const trimsByClip = new Map<string, AxcutTrimRange[]>();
	return timeline.smartMarkers.flatMap((candidate) => {
		if (candidate.status !== "active") return [];
		const clip = candidate.clipId
			? clips.get(candidate.clipId)
			: timeline.clips.find((c) => clipMarker(candidate, c));
		if (!clip) return [];
		const marker = clipMarker(candidate, clip);
		if (!marker) return [];
		const span = trimToTimelineSpan(marker, [clip]);
		const sourceCut = { ...marker, startSec: marker.cutStartSec, endSec: marker.cutEndSec };
		const cut = trimToTimelineSpan(sourceCut, [clip]);
		if (!span || !cut) return [];
		let trims = trimsByClip.get(clip.id);
		if (!trims) {
			trims = timeline.trimRanges.filter((t) => trimAppliesToClip(t, clip)).sort(byStart);
			trimsByClip.set(clip.id, trims);
		}
		const savings = uncovered(sourceCut, trims).reduce((sum, s) => sum + s.endSec - s.startSec, 0);
		return savings > 0 ? [{ marker, span, cut, savings }] : [];
	});
}

export function restoreUntrimmedMarkers(timeline: AxcutTimeline, trimRanges: AxcutTrimRange[]) {
	const smartMarkers = timeline.smartMarkers.map((m) => {
		if (m.status !== "applied") return m;
		const c = timeline.clips.find((clip) => clipMarker(m, clip));
		if (
			!c ||
			trimRanges.some(
				(t) => trimAppliesToClip(t, c) && t.startSec < m.cutEndSec && t.endSec > m.cutStartSec,
			)
		)
			return m;
		return { ...m, status: "active" as const };
	});
	return { ...timeline, trimRanges, smartMarkers };
}
