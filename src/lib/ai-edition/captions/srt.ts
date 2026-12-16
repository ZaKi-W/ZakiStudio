import { createId } from "../document/ids";
import { resolvePlaybackSegments } from "../document/timeline";
import type { AxcutDocument } from "../schema";
import { findFirstMatchSpan, prepareFirstMatchSpans } from "../timeline/interval-index";
import type { SpeedRegion } from "../timeline/speed";
import { projectRegionsToSource } from "../timeline/timelineMap";
import { type CaptionCue, deriveCaptionCues } from "./cues";
import { getCaptionSettings } from "./settings";
import { getCaptionTranslations } from "./translations";

/** Formats a millisecond offset as standard SRT timestamp `HH:MM:SS,mmm`. */
export function formatSrtTimestamp(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	const hours = Math.floor(safe / 3_600_000);
	const minutes = Math.floor((safe % 3_600_000) / 60_000);
	const seconds = Math.floor((safe % 60_000) / 1000);
	const millis = safe % 1000;
	return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

/**
 * Derives the companion `.srt` file path next to an exported video path
 * (e.g. `/Users/a/demo.mp4` -> `/Users/a/demo.srt`).
 */
export function deriveSrtExportPath(videoPath: string): string {
	const trimmed = videoPath.trim();
	if (/\.[a-z0-9]+$/i.test(trimmed)) {
		return trimmed.replace(/\.[a-z0-9]+$/i, ".srt");
	}
	return `${trimmed}.srt`;
}

/** Serializes caption cues (single-language or bilingual) to standard UTF-8 SRT. */
export function serializeCuesToSrt(cues: readonly CaptionCue[]): string {
	const blocks: string[] = [];
	let index = 1;
	for (const cue of cues) {
		const primary = cue.text.trim();
		const secondary = cue.secondaryText?.trim();
		if (!primary && !secondary) continue;
		const startMs = Math.max(0, Math.round(cue.startMs));
		const endMs = Math.max(startMs + 1, Math.round(cue.endMs));
		const lines = secondary ? `${primary}\n${secondary}` : primary;
		blocks.push(
			`${index}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${lines}`,
		);
		index += 1;
	}
	return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}

/**
 * Builds the exported `.srt` subtitle content for `document`, honoring trims,
 * speed regions, active language, and bilingual/translation-only settings.
 * Always derives cues even if burned-in captions are hidden on the video so
 * users can export a clean video + external `.srt` sidecar.
 */
export function buildDocumentSrt(document: AxcutDocument): { srt: string; cueCount: number } {
	const visibleClips = resolvePlaybackSegments(
		document.timeline.clips,
		document.timeline.trimRanges,
	);
	if (visibleClips.length === 0) return { srt: "", cueCount: 0 };

	const trimmedDoc: AxcutDocument = {
		...document,
		timeline: {
			...document.timeline,
			clips: visibleClips,
		},
	};
	const settings = { ...getCaptionSettings(document), enabled: true };
	const translations = getCaptionTranslations(document);
	const rawCues = deriveCaptionCues(trimmedDoc, settings, translations);
	if (rawCues.length === 0) return { srt: "", cueCount: 0 };

	const rawSpeedRegions = (document.legacyEditor as Record<string, unknown> | null)?.speedRegions;
	const speedRegions: SpeedRegion[] = Array.isArray(rawSpeedRegions)
		? rawSpeedRegions.filter(
				(r): r is SpeedRegion =>
					Boolean(r) &&
					typeof r === "object" &&
					Number.isFinite((r as SpeedRegion).startMs) &&
					Number.isFinite((r as SpeedRegion).endMs) &&
					Number.isFinite((r as SpeedRegion).speed) &&
					(r as SpeedRegion).speed > 0,
			)
		: [];

	if (!speedRegions.length) return { srt: serializeCuesToSrt(rawCues), cueCount: rawCues.length };

	// Native export resolves raw ruler ranges and clip anchors in source time.
	// Move each surviving piece into the same compressed timeline as the cues.
	const projected = projectRegionsToSource(
		speedRegions,
		visibleClips,
		document.timeline.clips,
		() => createId("speed"),
	);
	if (!projected.length) return { srt: serializeCuesToSrt(rawCues), cueCount: rawCues.length };
	const intervals = projected.map(({ clipIndex, startMs, endMs, speed }) => {
		const clip = visibleClips[clipIndex!];
		const shift = (clip.timelineStartSec - clip.sourceStartSec) * 1000;
		return {
			start: Math.max(clip.timelineStartSec * 1000, startMs + shift),
			end: Math.min(clip.timelineEndSec * 1000, endMs + shift),
			speed,
		};
	});
	// Fill gaps at normal speed with lowest priority. Precompute each span's
	// output start once, so each cue boundary requires only a binary search.
	intervals.push({
		start: 0,
		end: visibleClips[visibleClips.length - 1].timelineEndSec * 1000,
		speed: 1,
	});
	const prepared = prepareFirstMatchSpans(intervals);
	let outputMs = 0;
	const starts = new Map<number, number>();
	for (const { start, end, itemIndex } of prepared.spans) {
		starts.set(start, outputMs);
		outputMs += (end - start) / intervals[itemIndex].speed;
	}
	const toOutputMs = (ms: number) => {
		const span = findFirstMatchSpan(prepared, ms);
		if (!span) return Math.round(outputMs);
		return Math.round(
			starts.get(span.start)! + (ms - span.start) / intervals[span.itemIndex].speed,
		);
	};
	const warpedCues = rawCues.map((cue) => ({
		...cue,
		startMs: toOutputMs(cue.startMs),
		endMs: toOutputMs(cue.endMs),
	}));

	return {
		srt: serializeCuesToSrt(warpedCues),
		cueCount: warpedCues.length,
	};
}
