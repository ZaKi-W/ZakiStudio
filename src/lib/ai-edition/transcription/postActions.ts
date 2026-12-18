import { nativeBridgeClient } from "@/native/client";
import {
	applyProofreadCorrections,
	getCaptionTranslations,
	patchCaptionSettings,
	putCaptionTranslation,
	untranslatedUnits,
} from "../captions";
import { translationLanguageLabel } from "../captions/languages";
import type { AxcutDocument } from "../schema";
import { useProjectStore } from "../store/projectStore";
import { buildSmartMarkerInputs, transcriptFingerprint } from "../timeline/smart-markers";
import { readSttVocabulary } from "./promptSettings";

type Progress = (completed: number, total: number) => void;

export class TranscriptChangedError extends Error {
	constructor() {
		super("The timeline or captions changed. Please retry.");
	}
}

export class NoCaptionsError extends Error {
	constructor() {
		super("No captions to process.");
	}
}

function project(projectId: string) {
	const doc = useProjectStore.getState().document;
	if (!doc || doc.project.id !== projectId) throw new TranscriptChangedError();
	return doc;
}

async function commit(doc: AxcutDocument) {
	const store = useProjectStore.getState();
	store.setDocument(doc);
	await store.saveDocument(doc);
}

function captionTargets(doc: AxcutDocument, allowEmptyTimeline = true) {
	const ids = new Set(doc.timeline.clips.map((clip) => clip.assetId));
	const targets = doc.transcripts.filter(
		(tr) => (ids.has(tr.assetId) || (allowEmptyTimeline && !ids.size)) && tr.segments.length,
	);
	if (!targets.length) throw new NoCaptionsError();
	return targets;
}

export async function runCaptionProofread(projectId: string) {
	const targets = captionTargets(project(projectId));
	const vocabulary = readSttVocabulary();
	const patches = new Map<string, Record<string, string>>();
	for (const transcript of targets) {
		project(projectId);
		const result = await nativeBridgeClient.aiEdition.proofreadCaptions({
			segments: transcript.segments.map(({ id, text }) => ({ id, text })),
			language: transcript.language,
			vocabulary,
		});
		if (!result.success) throw new Error(result.error ?? "AI caption proofreading failed.");
		patches.set(transcript.assetId, result.segments);
	}

	// Merge against the latest document, preserving edits made during proofreading.
	let doc = project(projectId);
	let changed = 0;
	for (const transcript of targets) {
		const patch = patches.get(transcript.assetId);
		if (!patch) continue;
		const applied = applyProofreadCorrections(doc, transcript.assetId, patch, transcript);
		doc = applied.document;
		changed += applied.changedCount;
	}
	if (changed) await commit(doc);
	return changed;
}

export async function runCaptionBilingualTranslation(
	targetLanguage: string,
	projectId: string,
	onProgress?: Progress,
	mode: "bilingual" | "preserve" = "bilingual",
) {
	const label = translationLanguageLabel(targetLanguage);
	const targets = captionTargets(project(projectId), mode === "bilingual");
	for (const [index, { assetId }] of targets.entries()) {
		onProgress?.(index, targets.length);
		const doc = project(projectId);
		const transcript = doc.transcripts.find((tr) => tr.assetId === assetId);
		if (!transcript) throw new TranscriptChangedError();
		const pending = untranslatedUnits(transcript, getCaptionTranslations(doc), targetLanguage);
		if (!pending.length) continue;

		const result = await nativeBridgeClient.aiEdition.translateCaptions({
			segments: pending.map(({ id, text }) => ({ id, text })),
			targetLanguage: label,
			sourceLanguage: transcript.language,
		});

		if (Object.keys(result.segments).length) {
			const latest = project(projectId);
			const current = latest.transcripts.find((tr) => tr.assetId === assetId);
			if (!current || current.language !== transcript.language) throw new TranscriptChangedError();
			// Unit IDs survive text edits. Require both the original source and
			// an empty translation slot before merging the asynchronous result.
			const remaining = new Map(
				untranslatedUnits(current, getCaptionTranslations(latest), targetLanguage).map((unit) => [
					unit.id,
					unit.text,
				]),
			);
			if (pending.some((unit) => remaining.get(unit.id) !== unit.text))
				throw new TranscriptChangedError();
			await commit(
				putCaptionTranslation(latest, {
					language: targetLanguage,
					label,
					assetId,
					segments: result.segments,
					model: result.model,
				}),
			);
		}
		if (!result.success) throw new Error(result.error ?? "Caption translation failed.");
	}

	await commit(
		patchCaptionSettings(project(projectId), {
			language: targetLanguage,
			enabled: true,
			...(mode === "bilingual" ? { translationOnly: false } : {}),
		}),
	);
	onProgress?.(targets.length, targets.length);
}

export async function runSmartMarkersAnalysis(projectId: string, onProgress?: Progress) {
	const doc = project(projectId);
	const fingerprint = transcriptFingerprint(doc);
	const inputs = buildSmartMarkerInputs(doc);
	const currentDocument = () => {
		const latest = project(projectId);
		if (transcriptFingerprint(latest) !== fingerprint) throw new TranscriptChangedError();
		return latest;
	};
	if (!inputs.length && doc.timeline.smartMarkers.length) {
		await commit({ ...doc, timeline: { ...doc.timeline, smartMarkers: [] } });
	}

	let totalMarkers = 0;
	for (const [index, input] of inputs.entries()) {
		currentDocument();
		onProgress?.(index, inputs.length);
		const result = await nativeBridgeClient.aiEdition.analyzeSmartMarkers({ inputs: [input] });
		const latest = currentDocument();
		const clip = latest.timeline.clips.find((c) => c.id === input.clipId);
		if (
			!clip ||
			clip.assetId !== input.assetId ||
			clip.sourceStartSec !== input.sourceStartSec ||
			clip.sourceEndSec !== input.sourceEndSec
		)
			throw new TranscriptChangedError();

		const others = latest.timeline.smartMarkers.filter((m) => m.clipId !== input.clipId);
		totalMarkers += result.markers.length;
		if (result.markers.length || others.length !== latest.timeline.smartMarkers.length) {
			await commit({
				...latest,
				timeline: { ...latest.timeline, smartMarkers: [...others, ...result.markers] },
			});
		}
	}
	onProgress?.(inputs.length, inputs.length);
	return { totalMarkers, fingerprint };
}
