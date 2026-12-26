// Imported assets are transcribed on request. New recordings can opt into
// background transcription via enqueueAuto. The document owns transcripts,
// and this store tracks pending, running and failed jobs across project changes.
// The pump processes one job at a time to bound audio extraction memory use.

import { useEffect, useMemo } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, type Locale } from "@/i18n/config";
import { getAvailableLocales, translate } from "@/i18n/loader";
import { transcribeAsset, withTranscript } from "../document/transcribe";
import type { AxcutDocument } from "../schema";
import {
	NoCaptionsError,
	runCaptionBilingualTranslation,
	runCaptionProofread,
	runSmartMarkersAnalysis,
	TranscriptChangedError,
} from "../transcription/postActions";
import {
	type AssetTranscriptionView,
	classifyTranscriptionError,
	deriveAssetStatus,
	findAssetTranscript,
	isAbortError,
	isPermanentFailure,
	progressFraction,
	resolveTranscriptGate,
	type TranscriptGate,
	type TranscriptionFailure,
	type TranscriptionPhase,
	type TranscriptionProgress,
	transcriptHasSpeech,
	transcriptRelevantAssetIds,
} from "../transcription/status";
import { useLlmStore } from "./llmStore";
import { useProjectStore } from "./projectStore";

export type PostTranscriptionActionId = "proofread" | "bilingual" | "smartMarkers";

export const POST_TRANSCRIPTION_ACTION_ORDER: readonly PostTranscriptionActionId[] = [
	"proofread",
	"bilingual",
	"smartMarkers",
] as const;

export interface PostTranscriptionConfig {
	/** Run AI caption proofreading once transcription finishes (when AI is configured). On by default. */
	proofread: boolean;
	/** Translate captions & enable bilingual display after transcription/proofread. Off by default. */
	bilingual: boolean;
	/** Target language code for bilingual captions (e.g. `"en"`, `"zh"`). */
	bilingualTarget: string;
	/** Run smart marker analysis ("smart segmentation / rough-cut") after transcription/proofread (when AI is configured). On by default. */
	smartMarkers: boolean;
}

export type PostActionStepStatus = "running" | "done" | "failed";

export interface PostActionStepState {
	status: PostActionStepStatus;
	error?: string;
}

export interface PostTranscriptionPipelineState {
	status: "idle" | "running" | "done" | "error";
	activeStep: PostTranscriptionActionId | null;
	/** 0..100 progress for the currently running post-action step, when measurable. */
	stepProgress: number | null;
	steps: Partial<Record<PostTranscriptionActionId, PostActionStepState>>;
}

const DEFAULT_POST_ACTIONS: PostTranscriptionConfig = {
	proofread: true,
	bilingual: false,
	bilingualTarget: "en",
	smartMarkers: true,
};

const IDLE_PIPELINE: PostTranscriptionPipelineState = {
	status: "idle",
	activeStep: null,
	stepProgress: null,
	steps: {},
};

export interface TranscriptionJob {
	status: "queued" | "running" | "failed";
	/** Set when a run picks the job up. Identifies THIS attempt, so a run that
	 *  finishes after the user asked for another one cannot clear its successor. */
	runId?: number;
	phase?: TranscriptionPhase;
	/** Chunk progress while transcribing; absent until the first chunk lands. */
	progress?: TranscriptionProgress;
	/** `"auto"` unless the user forced a language from the media card. */
	language: string;
	failure?: TranscriptionFailure;
	/** User-triggered runs get a toast on success; the background pass stays quiet. */
	manual: boolean;
}

interface TranscriptionState {
	/** Project the jobs belong to — switching projects drops them all. */
	projectId: string | null;
	jobs: Record<string, TranscriptionJob>;
	/** Tracks the current transcription batch so global percentage stays smooth across multi-clip runs. */
	batchCompleted: number;
	/** User-opted follow-up actions queued to run automatically once transcription finishes. */
	postActions: PostTranscriptionConfig;
	/** Live execution state of the post-transcription pipeline. */
	pipeline: PostTranscriptionPipelineState;

	/** Reconcile the queue with a document. Idempotent; safe to call on every document change. */
	sync: (document: AxcutDocument | null) => void;
	/** Queue a quiet background transcription for a newly recorded asset landing in the editor. */
	enqueueAuto: (assetId: string) => void;
	/** Transcribe (or re-transcribe) one asset now. Resolves once the run settles. */
	request: (assetId: string, language?: string) => Promise<void>;
	/**
	 * What the panes' "Transcribe now" button asks for: every asset the timeline
	 * plays that still has no transcript. NOT just the primary asset — a project
	 * whose first (primary) media is a silent screen capture would otherwise
	 * leave that button unable to transcribe the talking clip next to it.
	 */
	requestTimelineTranscripts: () => Promise<void>;
	/** Toggle a follow-up action on/off for the current transcription batch. */
	togglePostAction: (action: PostTranscriptionActionId) => void;
	/** Choose the target language for automatic bilingual captions. */
	setBilingualTarget: (language: string) => void;
	/** Dismiss the completed/error post-action summary badge. */
	dismissPipelineResult: () => void;
	reset: () => void;
}

/** The local engine is only reachable through the preload bridge. */
function hasLocalSttEngine(): boolean {
	if (typeof window === "undefined") return false;
	return typeof window.electronAPI?.stt?.transcribe === "function";
}

/**
 * Toasts fired outside React still have to speak the user's language. Same
 * source as `I18nProvider` (stored preference, else the default), validated so
 * a stale value can't push `translate` onto a locale it doesn't have.
 */
function toastText(key: string, vars?: Record<string, string | number>): string {
	let locale: Locale = DEFAULT_LOCALE;
	try {
		const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
		if (stored && getAvailableLocales().includes(stored as Locale)) locale = stored as Locale;
	} catch {
		// localStorage may be unavailable — the default locale is a fine answer.
	}
	return translate(locale, "editor", key, vars);
}

export const useTranscriptionStore = create<TranscriptionState>((set, get) => ({
	projectId: null,
	jobs: {},
	batchCompleted: 0,
	postActions: { ...DEFAULT_POST_ACTIONS },
	pipeline: { ...IDLE_PIPELINE },

	sync(document) {
		if (!document) {
			if (get().projectId !== null || Object.keys(get().jobs).length > 0) get().reset();
			return;
		}
		if (document.project.id !== get().projectId) {
			get().reset();
			set({ projectId: document.project.id });
		}

		const assetIds = new Set(document.assets.map((a) => a.id));
		const jobs = get().jobs;
		let next: Record<string, TranscriptionJob> | null = null;
		const patch = () => {
			if (!next) next = { ...jobs };
			return next;
		};

		// An asset the user removed takes its job with it (the run itself is
		// dropped by `runJob`, which re-reads the document before starting).
		for (const assetId of Object.keys(jobs)) {
			if (!assetIds.has(assetId)) delete patch()[assetId];
		}

		// Imported media library assets stay idle until the user clicks Transcribe
		// on the media card or right-clicks a clip on the timeline; screen
		// recordings landing in the editor opt in explicitly via `enqueueAuto`.
		if (next) {
			set({ jobs: next });
		}
	},

	enqueueAuto(assetId) {
		if (!hasLocalSttEngine()) return;
		const document = useProjectStore.getState().document;
		if (!document) return;
		if (document.project.id !== get().projectId) get().sync(document);
		const asset = document.assets.find((a) => a.id === assetId);
		if (!asset || asset.transcriptionFailure) return;
		if (findAssetTranscript(document, assetId)) return;
		const existing = get().jobs[assetId];
		if (existing && existing.status !== "failed") return;
		set((state) => ({
			jobs: { ...state.jobs, [assetId]: { status: "queued", language: "auto", manual: false } },
			pipeline: state.pipeline.status === "running" ? state.pipeline : { ...IDLE_PIPELINE },
		}));
		void pump();
	},

	request(assetId, language = "auto") {
		// A manual run can be the first thing that happens in a project (the
		// auto pass is off without a local engine), so adopt the loaded project
		// before queueing — `runJob` refuses to write into a document the queue
		// doesn't belong to.
		const document = useProjectStore.getState().document;
		if (document && document.project.id !== get().projectId) get().sync(document);
		// Asking again for an asset that is mid-run (regenerate in another
		// language while the background pass is on it) supersedes that run
		// instead of queueing behind it and losing the language.
		if (activeRun?.assetId === assetId) abortActiveRun();
		const settled = waitForSettle(assetId);
		set((state) => ({
			jobs: { ...state.jobs, [assetId]: { status: "queued", language, manual: true } },
			pipeline: state.pipeline.status === "running" ? state.pipeline : { ...IDLE_PIPELINE },
		}));
		void pump();
		return settled;
	},

	requestTimelineTranscripts() {
		const document = useProjectStore.getState().document;
		if (!document) return Promise.resolve();
		get().sync(document);
		const targets = transcriptRelevantAssetIds(document).filter((assetId) => {
			if (findAssetTranscript(document, assetId)) return false;
			// A media with no audio track can only fail again — asking for it here
			// would buy the user a run and an error toast for nothing. The per-asset
			// regenerate in the media stage stays available for the stubborn case.
			return !document.assets.find((a) => a.id === assetId)?.transcriptionFailure;
		});
		if (targets.length === 0) return Promise.resolve();
		return Promise.all(
			targets.map((assetId) => {
				// Already queued or running: the background pass owns that run, so
				// wait for it instead of superseding it with an identical one.
				const job = get().jobs[assetId];
				if (job && job.status !== "failed") return waitForSettle(assetId);
				return get().request(assetId);
			}),
		).then(() => undefined);
	},

	togglePostAction(action) {
		set((state) => ({
			postActions: {
				...state.postActions,
				[action]: !state.postActions[action],
			},
		}));
	},

	setBilingualTarget(language) {
		if (!language) return;
		set((state) => ({
			postActions: {
				...state.postActions,
				bilingualTarget: language,
			},
		}));
	},

	dismissPipelineResult() {
		set((state) =>
			state.pipeline.status === "running" ? state : { pipeline: { ...IDLE_PIPELINE } },
		);
	},

	reset() {
		abortActiveRun();
		pipelineEpoch += 1;
		const pending = Object.keys(get().jobs);
		set({
			projectId: null,
			jobs: {},
			batchCompleted: 0,
			postActions: { ...DEFAULT_POST_ACTIONS },
			pipeline: { ...IDLE_PIPELINE },
		});
		for (const assetId of pending) flushSettleWaiters(assetId);
	},
}));

// ─── The pump ──────────────────────────────────────────────────────
// Module state, not store state: none of it is rendered, and keeping it out of
// the store means a re-render can never observe a half-started run.

let pumping: Promise<void> | null = null;
let activeRun: { assetId: string; controller: AbortController } | null = null;
let pipelineEpoch = 0;
const settleWaiters = new Map<string, Array<() => void>>();

function waitForSettle(assetId: string): Promise<void> {
	return new Promise((resolve) => {
		const waiters = settleWaiters.get(assetId);
		if (waiters) waiters.push(resolve);
		else settleWaiters.set(assetId, [resolve]);
	});
}

function flushSettleWaiters(assetId: string): void {
	const waiters = settleWaiters.get(assetId);
	if (!waiters) return;
	settleWaiters.delete(assetId);
	for (const resolve of waiters) resolve();
}

function abortActiveRun(): void {
	activeRun?.controller.abort();
	activeRun = null;
}

/**
 * Hand a queued job to a run: stamps it with the run's id, which every later
 * write checks. A `request` made mid-run replaces the entry with a fresh
 * (unstamped) one, and that stamp is what stops the outgoing run from
 * reporting its own status — or its deletion — over its successor.
 */
function claimJob(projectId: string, assetId: string, runId: number): boolean {
	let claimed = false;
	useTranscriptionStore.setState((state) => {
		if (state.projectId !== projectId) return state;
		const job = state.jobs[assetId];
		if (!job || job.status !== "queued") return state;
		claimed = true;
		return {
			jobs: {
				...state.jobs,
				[assetId]: {
					...job,
					runId,
					status: "running",
					phase: "extracting-audio",
					failure: undefined,
				},
			},
		};
	});
	return claimed;
}

/** Patch the job a run owns. No-op once that run has been superseded. */
function patchJob(assetId: string, runId: number, patch: Partial<TranscriptionJob>): void {
	useTranscriptionStore.setState((state) => {
		const job = state.jobs[assetId];
		if (!job || job.runId !== runId) return state;
		return { jobs: { ...state.jobs, [assetId]: { ...job, ...patch } } };
	});
}

/**
 * Give every still-queued job the verdict that just came back from the engine.
 * Waiters are flushed so a `requestTimelineTranscripts()` awaiting the batch
 * settles instead of hanging on runs that will never happen.
 */
function failRemainingQueue(projectId: string, failure: TranscriptionFailure): void {
	const queued = Object.entries(useTranscriptionStore.getState().jobs)
		.filter(([, job]) => job.status === "queued")
		.map(([assetId]) => assetId);
	if (queued.length === 0) return;
	useTranscriptionStore.setState((state) => {
		if (state.projectId !== projectId) return state;
		const jobs = { ...state.jobs };
		for (const assetId of queued) {
			const job = jobs[assetId];
			if (job?.status !== "queued") continue;
			jobs[assetId] = { ...job, status: "failed", phase: undefined, progress: undefined, failure };
		}
		return { jobs };
	});
	for (const assetId of queued) flushSettleWaiters(assetId);
}

/** True while `runId` is still the attempt the store is tracking for this asset. */
function isCurrentRun(assetId: string, runId: number): boolean {
	return useTranscriptionStore.getState().jobs[assetId]?.runId === runId;
}

/**
 * Remove a job once it has settled. With a `runId`, only the entry that run
 * owns. Waiters are flushed whenever the entry is gone: a caller superseded by
 * a newer request is waiting on that newer run, which flushes them in turn.
 */
function dropJob(assetId: string, runId?: number): void {
	useTranscriptionStore.setState((state) => {
		const job = state.jobs[assetId];
		if (!job) return state;
		if (runId !== undefined && job.runId !== runId) return state;
		const jobs = { ...state.jobs };
		delete jobs[assetId];
		return { jobs };
	});
	if (useTranscriptionStore.getState().jobs[assetId] === undefined) flushSettleWaiters(assetId);
}

/**
 * Remember a deterministic failure on the asset so the next project open shows
 * "no audio" straight away instead of re-extracting the audio to rediscover it.
 * Best-effort: a save that loses a race with a user edit is not worth a toast.
 */
async function persistPermanentFailure(
	projectId: string,
	assetId: string,
	failure: TranscriptionFailure,
): Promise<void> {
	const kind = failure.kind;
	if (!isPermanentFailure(kind)) return;
	const project = useProjectStore.getState();
	const doc = project.document;
	if (!doc || doc.project.id !== projectId) return;
	if (!doc.assets.some((a) => a.id === assetId)) return;
	try {
		await project.saveDocument({
			...doc,
			assets: doc.assets.map((a) =>
				a.id === assetId
					? {
							...a,
							transcriptionFailure: {
								kind,
								message: failure.message,
								at: new Date().toISOString(),
							},
						}
					: a,
			),
		});
	} catch (error) {
		console.warn("[transcription] could not persist the failure on the asset:", error);
	}
}

let runSeq = 0;

async function runJob(
	assetId: string,
	job: TranscriptionJob,
): Promise<"saved" | "failed" | undefined> {
	const projectId = useTranscriptionStore.getState().projectId;
	const doc = useProjectStore.getState().document;
	if (
		!projectId ||
		!doc ||
		doc.project.id !== projectId ||
		!doc.assets.some((a) => a.id === assetId)
	) {
		// Nothing this run could legally write to. Drop it rather than leave it
		// queued — `drain` would otherwise pick the same job forever.
		dropJob(assetId);
		return;
	}

	const runId = ++runSeq;
	if (!claimJob(projectId, assetId, runId)) return;
	const controller = new AbortController();
	activeRun = { assetId, controller };

	try {
		const transcript = await transcribeAsset(doc, assetId, {
			language: job.language,
			signal: controller.signal,
			// `TranscribeStatus` and `TranscriptionPhase` are the same vocabulary on
			// purpose (see status.ts), so this no longer needs a cast. `progress`
			// only arrives during "transcribing"; carrying it through undefined the
			// rest of the time is what lets the UI fall back to a spinner instead
			// of a bar frozen at 0%.
			onStatus: (status) =>
				patchJob(assetId, runId, {
					phase: status.phase,
					progress:
						status.completedSec !== undefined && status.totalSec !== undefined
							? { completedSec: status.completedSec, totalSec: status.totalSec }
							: undefined,
				}),
		});
		if (controller.signal.aborted) {
			dropJob(assetId, runId);
			return;
		}
		// The user may have switched projects while whisper was working — writing
		// the transcript now would attach it to the document that is loaded today.
		const current = useProjectStore.getState().document;
		if (!current || current.project.id !== projectId) {
			dropJob(assetId, runId);
			return;
		}
		// One save: the transcript, and (on a successful retry) the removal of
		// the verdict remembered on the asset.
		await useProjectStore.getState().saveDocument(
			withTranscript(
				{
					...current,
					assets: current.assets.map((a) =>
						a.id === assetId && a.transcriptionFailure ? { ...a, transcriptionFailure: null } : a,
					),
				},
				transcript,
			),
		);
		if (!isCurrentRun(assetId, runId)) return;
		dropJob(assetId, runId);
		useTranscriptionStore.setState((state) => ({
			batchCompleted: state.batchCompleted + 1,
		}));
		if (job.manual) toast.success(toastText("mediaStage.transcriptReady"));
		return "saved";
	} catch (error) {
		if (isAbortError(error) || controller.signal.aborted) {
			dropJob(assetId, runId);
			return;
		}
		if (!isCurrentRun(assetId, runId)) return; // superseded by a newer request
		const failure = classifyTranscriptionError(error);
		patchJob(assetId, runId, { status: "failed", phase: undefined, progress: undefined, failure });
		useTranscriptionStore.setState((state) => ({
			batchCompleted: state.batchCompleted + 1,
		}));
		flushSettleWaiters(assetId);
		await persistPermanentFailure(projectId, assetId, failure);
		// A transient failure is about the ENGINE, not about this media: the model
		// download died, whisper-server didn't come up. Marching the rest of the
		// queue into the same wall would spend a full retry budget per asset and
		// stack one identical toast per asset. Fail them with the same verdict
		// instead — the gate then reads "failed" (not "queued forever"), and one
		// manual retry re-runs them all once the engine is back.
		if (failure.kind === "error") failRemainingQueue(projectId, failure);
		// A silent recording is an expected outcome, not an incident: the media
		// card and every gated button already say so. Only surface the noisy
		// (retryable) failures, plus anything the user asked for by hand.
		if (failure.kind === "error" || job.manual) {
			toast.error(toastText("mediaStage.transcriptionFailed"), { description: failure.message });
		}
		return "failed";
	} finally {
		if (activeRun?.controller === controller) activeRun = null;
	}
}

function nextQueuedJob(): [string, TranscriptionJob] | null {
	const { jobs } = useTranscriptionStore.getState();
	for (const [assetId, job] of Object.entries(jobs)) {
		if (job.status === "queued") return [assetId, job];
	}
	return null;
}

function clearPostActions() {
	useTranscriptionStore.setState(({ postActions }) => ({
		postActions: { ...DEFAULT_POST_ACTIONS, bilingualTarget: postActions.bilingualTarget },
	}));
}

/**
 * Execute any follow-up actions the user opted into while transcription was in
 * flight. Re-checks `postActions` before every step so toggling an upcoming
 * step mid-pipeline takes effect immediately.
 */
async function runPostTranscriptionPipeline(projectId: string): Promise<void> {
	const epoch = pipelineEpoch;
	let hadFailure = false;
	const onProgress = (completed: number, total: number) => {
		if (pipelineEpoch !== epoch || total <= 0) return;
		useTranscriptionStore.setState(({ pipeline }) => ({
			pipeline: { ...pipeline, stepProgress: Math.round((completed / total) * 100) },
		}));
	};

	for (const step of POST_TRANSCRIPTION_ACTION_ORDER) {
		if (pipelineEpoch !== epoch) return;
		const state = useTranscriptionStore.getState();
		if (state.projectId !== projectId) return;
		if (!state.postActions[step]) continue;

		useTranscriptionStore.setState((prev) => ({
			pipeline: {
				...prev.pipeline,
				status: "running",
				activeStep: step,
				stepProgress: null,
				steps: {
					...prev.pipeline.steps,
					[step]: { status: "running" },
				},
			},
		}));

		try {
			if (step === "proofread") {
				await runCaptionProofread(projectId);
			} else if (step === "bilingual") {
				await runCaptionBilingualTranslation(
					state.postActions.bilingualTarget,
					projectId,
					onProgress,
				);
			} else {
				await runSmartMarkersAnalysis(projectId, onProgress);
			}

			if (pipelineEpoch !== epoch) return;
			useTranscriptionStore.setState((prev) => ({
				pipeline: {
					...prev.pipeline,
					stepProgress: 100,
					steps: {
						...prev.pipeline.steps,
						[step]: { status: "done" },
					},
				},
			}));
		} catch (error) {
			if (pipelineEpoch !== epoch) return;
			hadFailure = true;
			const message =
				error instanceof TranscriptChangedError
					? toastText("smartMarkers.changed")
					: error instanceof NoCaptionsError
						? toastText("mediaStage.noTranscript")
						: error instanceof Error
							? error.message
							: String(error);
			useTranscriptionStore.setState((prev) => ({
				pipeline: {
					...prev.pipeline,
					stepProgress: null,
					steps: {
						...prev.pipeline.steps,
						[step]: { status: "failed", error: message },
					},
				},
			}));
			toast.error(
				toastText("topbar.transcriptionStepFailed", {
					step: toastText(`topbar.postAction.${step}`),
				}),
				{
					description: message,
				},
			);
		}
	}

	if (pipelineEpoch !== epoch) return;

	clearPostActions();
	useTranscriptionStore.setState(({ pipeline }) => ({
		pipeline: {
			...pipeline,
			status: hadFailure ? "error" : "done",
			activeStep: null,
			stepProgress: null,
		},
	}));

	if (!hadFailure) {
		toast.success(toastText("topbar.transcriptionPipelineDone"));
	}
}

/**
 * Check whether an AI provider is currently configured so automatic
 * post-transcription actions (AI calibration & smart segmentation) only run
 * when AI is available, and silently skip otherwise.
 */
async function hasConfiguredAiProvider(): Promise<boolean> {
	const llm = useLlmStore.getState();
	if (llm.snapshot !== null) return Boolean(llm.snapshot.config);
	const refreshed = await llm.refresh();
	return Boolean(refreshed?.config);
}

async function drain(): Promise<void> {
	const epoch = pipelineEpoch;
	const saved = new Set<string>();
	let failed = false;
	for (;;) {
		const next = nextQueuedJob();
		if (!next) break;
		const [assetId, job] = next;
		const result = await runJob(assetId, job);
		if (pipelineEpoch !== epoch) return;
		if (result === "saved") saved.add(assetId);
		if (result === "failed") failed = true;
		// Belt and braces: a run that neither settled nor failed its job would
		// make this loop spin. Drop it and move on.
		if (useTranscriptionStore.getState().jobs[assetId] === job) {
			console.warn("[transcription] job left queued after a run, dropping:", assetId);
			dropJob(assetId);
		}
	}

	useTranscriptionStore.setState({ batchCompleted: 0 });
	const { projectId, postActions } = useTranscriptionStore.getState();
	if (!POST_TRANSCRIPTION_ACTION_ORDER.some((step) => postActions[step])) return;

	// Project-wide actions must never run on old captions after a failed batch.
	const doc = useProjectStore.getState().document;
	if (
		failed ||
		!projectId ||
		doc?.project.id !== projectId ||
		!doc.transcripts.some((t) => saved.has(t.assetId) && transcriptHasSpeech(t))
	) {
		clearPostActions();
		return;
	}

	// If no AI provider is configured, finish cleanly after transcription without
	// attempting AI calibration or smart segmentation.
	if (!(await hasConfiguredAiProvider())) {
		if (pipelineEpoch !== epoch) return;
		clearPostActions();
		return;
	}
	if (pipelineEpoch !== epoch) return;

	await runPostTranscriptionPipeline(projectId);
}

function pump(): Promise<void> {
	if (pumping) return pumping;
	pumping = drain().finally(() => {
		pumping = null;
		// Jobs queued during AI work belong to a fresh batch. Chain it so idle
		// waiters also cover jobs queued just as the previous batch settled.
		if (nextQueuedJob()) {
			useTranscriptionStore.setState({ pipeline: IDLE_PIPELINE });
			return pump();
		}
	});
	return pumping;
}

/** Test/diagnostic helper: resolves once the queue has drained. */
export function whenTranscriptionIdle(): Promise<void> {
	return pumping ?? Promise.resolve();
}

// ─── React bindings ────────────────────────────────────────────────

/**
 * Mount once (the editor shell does). Keeps the queue reconciled with whatever
 * document is loaded — a new project, an imported asset, a removed one.
 */
export function useAutoTranscription(): void {
	const document = useProjectStore((s) => s.document);
	const sync = useTranscriptionStore((s) => s.sync);
	useEffect(() => {
		sync(document);
	}, [document, sync]);
}

/**
 * Per-asset transcription state, keyed by asset id — one subscription for a
 * whole media list instead of a hook per row (which a `.map()` can't have).
 *
 * There is deliberately no single-asset variant: every consumer either lists
 * media (this) or asks about a transcript-dependent action, and the answer for
 * an action is `useTimelineTranscriptGate` — resolved over the assets the
 * timeline plays, never over one asset picked as representative.
 */
export function useAssetTranscriptions(): Record<string, AssetTranscriptionView> {
	const document = useProjectStore((s) => s.document);
	const jobs = useTranscriptionStore((s) => s.jobs);
	return useMemo(() => {
		const views: Record<string, AssetTranscriptionView> = {};
		for (const asset of document?.assets ?? []) {
			views[asset.id] = deriveAssetStatus({
				assetId: asset.id,
				job: jobs[asset.id],
				transcript: findAssetTranscript(document, asset.id),
				persistedFailure: asset.transcriptionFailure,
			});
		}
		return views;
	}, [document, jobs]);
}

/**
 * Gate for the transcript-dependent timeline actions (Smart cuts): resolved
 * over the assets the timeline actually plays.
 */
export function useTimelineTranscriptGate(): TranscriptGate {
	const document = useProjectStore((s) => s.document);
	const jobs = useTranscriptionStore((s) => s.jobs);
	return useMemo(() => {
		const views = transcriptRelevantAssetIds(document).map((assetId) =>
			deriveAssetStatus({
				assetId,
				job: jobs[assetId],
				transcript: findAssetTranscript(document, assetId),
				persistedFailure:
					document?.assets.find((a) => a.id === assetId)?.transcriptionFailure ?? null,
			}),
		);
		return resolveTranscriptGate(views);
	}, [document, jobs]);
}

export interface GlobalTranscriptionSummary {
	/** True when any transcription job is queued/running. */
	isTranscribing: boolean;
	/** True when the global progress pill should be visible (transcribing, running post-actions, or showing result). */
	visible: boolean;
	/** 0..100 overall percentage across the active transcription batch. */
	percent: number;
	/** Current phase of the active transcription job, if any. */
	phase: TranscriptionPhase | null;
	/** Total jobs in the current transcription batch. */
	totalJobs: number;
	/** Completed jobs in the current transcription batch. */
	completedJobs: number;
	/** Number of user-selected post-transcription actions currently armed. */
	armedActionCount: number;
	postActions: PostTranscriptionConfig;
	pipeline: PostTranscriptionPipelineState;
}

/**
 * Aggregated transcription + post-action state for the global top-bar progress
 * indicator. Always exposes a concrete 0–100 percentage while transcribing.
 */
export function useGlobalTranscriptionProgress(): GlobalTranscriptionSummary {
	const jobs = useTranscriptionStore((s) => s.jobs);
	const batchCompleted = useTranscriptionStore((s) => s.batchCompleted);
	const postActions = useTranscriptionStore((s) => s.postActions);
	const pipeline = useTranscriptionStore((s) => s.pipeline);

	return useMemo(() => {
		const activeJobs = Object.values(jobs).filter(
			(j) => j.status === "running" || j.status === "queued",
		);
		const isTranscribing = activeJobs.length > 0;
		const runningJob = activeJobs.find((j) => j.status === "running") ?? null;
		const runningFraction = runningJob ? (progressFraction(runningJob.progress) ?? 0) : 0;
		const completedJobs = isTranscribing ? batchCompleted : 0;
		const totalJobs = completedJobs + activeJobs.length;
		const percent = isTranscribing
			? Math.min(
					100,
					Math.max(0, Math.round(((completedJobs + runningFraction) / totalJobs) * 100)),
				)
			: pipeline.status === "running"
				? (pipeline.stepProgress ?? 0)
				: pipeline.status === "done"
					? 100
					: 0;
		const armedActionCount =
			(postActions.proofread ? 1 : 0) +
			(postActions.bilingual ? 1 : 0) +
			(postActions.smartMarkers ? 1 : 0);
		const visible = isTranscribing || pipeline.status !== "idle";

		return {
			isTranscribing,
			visible,
			percent,
			phase: runningJob?.phase ?? (isTranscribing ? "extracting-audio" : null),
			totalJobs,
			completedJobs,
			armedActionCount,
			postActions,
			pipeline,
		};
	}, [jobs, batchCompleted, postActions, pipeline]);
}
