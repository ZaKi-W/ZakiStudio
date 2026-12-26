// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AxcutDocument, AxcutTranscript } from "../schema";
import { TranscriptChangedError } from "../transcription/postActions";
import { useLlmStore } from "./llmStore";
import { useProjectStore } from "./projectStore";
import { useTranscriptionStore, whenTranscriptionIdle } from "./transcriptionStore";

const bridgeMocks = vi.hoisted(() => ({
	save: vi.fn(),
}));

const transcribeMocks = vi.hoisted(() => ({
	transcribeAsset: vi.fn(),
}));

const postActionMocks = vi.hoisted(() => ({
	runCaptionProofread: vi.fn(),
	runCaptionBilingualTranslation: vi.fn(),
	runSmartMarkersAnalysis: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
	success: vi.fn(),
	error: vi.fn(),
}));

vi.mock("@/native/client", () => ({
	nativeBridgeClient: { aiEdition: { save: bridgeMocks.save } },
}));

vi.mock("../document/transcribe", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../document/transcribe")>();
	return { ...actual, transcribeAsset: transcribeMocks.transcribeAsset };
});

vi.mock("../transcription/postActions", async (importOriginal) => ({
	...(await importOriginal<typeof import("../transcription/postActions")>()),
	runCaptionProofread: postActionMocks.runCaptionProofread,
	runCaptionBilingualTranslation: postActionMocks.runCaptionBilingualTranslation,
	runSmartMarkersAnalysis: postActionMocks.runSmartMarkersAnalysis,
}));

vi.mock("sonner", () => ({ toast: { success: toastMocks.success, error: toastMocks.error } }));

function makeDoc(assetIds: string[], projectId = "proj_pipe"): AxcutDocument {
	return {
		schemaVersion: 7,
		project: {
			id: projectId,
			title: "Pipeline Test",
			createdAt: "2026-06-25T10:00:00.000Z",
			updatedAt: "2026-06-25T10:00:00.000Z",
			primaryAssetId: assetIds[0],
		},
		assets: assetIds.map((id) => ({
			id,
			kind: "video" as const,
			label: `${id}.mp4`,
			originalPath: `/tmp/${id}.mp4`,
			cameraTrack: null,
		})),
		transcript: null,
		transcripts: [],
		timeline: {
			clips: [],
			gaps: [],
			trimRanges: [],
			muteRanges: [],
			speedRanges: [],
			captionRanges: [],
			smartMarkers: [],
		},
		annotations: [],
		zoomRanges: [],
		legacyEditor: null,
	} as unknown as AxcutDocument;
}

function transcriptFor(assetId: string): AxcutTranscript {
	return {
		assetId,
		language: "zh",
		segments: [
			{ id: "seg_1", kind: "speech", startSec: 0, endSec: 2, text: "你好世界", wordIds: ["w_1"] },
		],
		words: [{ id: "w_1", segmentId: "seg_1", startSec: 0, endSec: 2, text: "你好世界" }],
	};
}

function deferred(): { promise: Promise<void>; release: () => void } {
	let release: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		release = () => resolve();
	});
	return { promise, release };
}

describe("useTranscriptionStore post-transcription pipeline", () => {
	beforeEach(() => {
		useTranscriptionStore.getState().reset();
		useProjectStore.getState().clear();
		useLlmStore.setState({
			snapshot: {
				config: { provider: "openai", model: "gpt-4o" },
				providers: [],
				providerConfigs: {},
			} as unknown as NonNullable<ReturnType<typeof useLlmStore.getState>["snapshot"]>,
		});
		bridgeMocks.save.mockReset();
		bridgeMocks.save.mockImplementation(async (document: AxcutDocument) => ({
			success: true,
			document,
		}));
		transcribeMocks.transcribeAsset.mockReset();
		postActionMocks.runCaptionProofread.mockReset();
		postActionMocks.runCaptionBilingualTranslation.mockReset();
		postActionMocks.runSmartMarkersAnalysis.mockReset();
		toastMocks.success.mockReset();
		toastMocks.error.mockReset();
	});

	it("drains requests queued during post-processing as a separate batch", async () => {
		const doc = makeDoc(["a1", "a2"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });
		transcribeMocks.transcribeAsset
			.mockResolvedValueOnce(transcriptFor("a1"))
			.mockResolvedValueOnce(transcriptFor("a2"));
		const started = deferred();
		const gate = deferred();
		postActionMocks.runCaptionProofread.mockImplementationOnce(async () => {
			started.release();
			await gate.promise;
			return 0;
		});
		postActionMocks.runSmartMarkersAnalysis.mockResolvedValue({
			totalMarkers: 0,
			fingerprint: "test",
		});
		const first = useTranscriptionStore.getState().request("a1");
		// Disable smartMarkers for this batch so only proofread runs on a1,
		// and disable both for the second batch once queued.
		useTranscriptionStore.getState().togglePostAction("smartMarkers");
		await started.promise;
		const second = useTranscriptionStore.getState().request("a2");
		expect(useTranscriptionStore.getState().jobs.a2.status).toBe("queued");
		// Turn off default post-actions for the second batch by unconfiguring AI after release.
		gate.release();
		useLlmStore.setState({
			snapshot: {
				config: null,
				providers: [],
				providerConfigs: {},
			} as unknown as NonNullable<ReturnType<typeof useLlmStore.getState>["snapshot"]>,
		});
		await whenTranscriptionIdle();
		expect(useTranscriptionStore.getState().jobs).toEqual({});
		await Promise.all([first, second]);
		expect(transcribeMocks.transcribeAsset).toHaveBeenCalledTimes(2);
		expect(postActionMocks.runCaptionProofread).toHaveBeenCalledTimes(1);
		expect(useTranscriptionStore.getState().pipeline.status).toBe("idle");
	});

	it.each([
		"failed",
		"partial",
		"silent",
	])("skips post-actions after a %s batch even with old captions", async (scenario) => {
		const doc = makeDoc(["a1", "a2"]);
		doc.transcripts = [transcriptFor("a1")];
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });
		if (scenario === "partial")
			transcribeMocks.transcribeAsset.mockResolvedValueOnce(transcriptFor("a1"));
		if (scenario === "silent") {
			transcribeMocks.transcribeAsset.mockResolvedValueOnce({
				...transcriptFor("a2"),
				words: [],
				segments: [],
			});
		} else {
			transcribeMocks.transcribeAsset.mockRejectedValueOnce(new Error("offline"));
		}
		const store = useTranscriptionStore.getState();
		store.sync(doc);
		if (scenario === "partial") void store.request("a1");
		await store.request("a2");
		await whenTranscriptionIdle();
		expect(postActionMocks.runCaptionProofread).not.toHaveBeenCalled();
		expect(postActionMocks.runSmartMarkersAnalysis).not.toHaveBeenCalled();
		expect(useTranscriptionStore.getState().postActions.proofread).toBe(true);
		expect(useTranscriptionStore.getState().postActions.smartMarkers).toBe(true);
		expect(useTranscriptionStore.getState().pipeline.status).toBe("idle");
	});

	it("automatically runs AI proofread and smartMarkers by default when AI is configured", async () => {
		const doc = makeDoc(["a1"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });
		transcribeMocks.transcribeAsset.mockResolvedValueOnce(transcriptFor("a1"));
		const callOrder: string[] = [];
		postActionMocks.runCaptionProofread.mockImplementationOnce(async () => {
			callOrder.push("proofread");
			return 1;
		});
		postActionMocks.runSmartMarkersAnalysis.mockImplementationOnce(async () => {
			callOrder.push("smartMarkers");
			return { totalMarkers: 2, fingerprint: "test" };
		});

		await useTranscriptionStore.getState().request("a1");
		await whenTranscriptionIdle();

		expect(callOrder).toEqual(["proofread", "smartMarkers"]);
		expect(postActionMocks.runCaptionBilingualTranslation).not.toHaveBeenCalled();
		expect(useTranscriptionStore.getState().pipeline.status).toBe("done");
	});

	it("skips AI post-actions cleanly when no AI provider is configured", async () => {
		useLlmStore.setState({
			snapshot: {
				config: null,
				providers: [],
				providerConfigs: {},
			} as unknown as NonNullable<ReturnType<typeof useLlmStore.getState>["snapshot"]>,
		});
		const doc = makeDoc(["a1"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });
		transcribeMocks.transcribeAsset.mockResolvedValueOnce(transcriptFor("a1"));

		await useTranscriptionStore.getState().request("a1");
		await whenTranscriptionIdle();

		expect(postActionMocks.runCaptionProofread).not.toHaveBeenCalled();
		expect(postActionMocks.runCaptionBilingualTranslation).not.toHaveBeenCalled();
		expect(postActionMocks.runSmartMarkersAnalysis).not.toHaveBeenCalled();
		expect(useTranscriptionStore.getState().pipeline.status).toBe("idle");
		expect(toastMocks.error).not.toHaveBeenCalled();
	});

	it("runs enabled actions in order (proofread -> bilingual -> smartMarkers) and resets to defaults", async () => {
		const doc = makeDoc(["a1"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });

		const gate = deferred();
		const callOrder: string[] = [];

		transcribeMocks.transcribeAsset.mockImplementationOnce(async () => {
			await gate.promise;
			return transcriptFor("a1");
		});
		postActionMocks.runCaptionProofread.mockImplementationOnce(async () => {
			callOrder.push("proofread");
			return 1;
		});
		postActionMocks.runCaptionBilingualTranslation.mockImplementationOnce(async (lang: string) => {
			callOrder.push(`bilingual:${lang}`);
		});
		postActionMocks.runSmartMarkersAnalysis.mockImplementationOnce(async () => {
			callOrder.push("smartMarkers");
			return { totalMarkers: 2, fingerprint: "test" };
		});

		const runPromise = useTranscriptionStore.getState().request("a1");
		// proofread & smartMarkers are already on by default; opt into bilingual too.
		useTranscriptionStore.getState().togglePostAction("bilingual");
		useTranscriptionStore.getState().setBilingualTarget("ja");

		gate.release();
		await runPromise;
		await whenTranscriptionIdle();

		expect(callOrder).toEqual(["proofread", "bilingual:ja", "smartMarkers"]);
		const state = useTranscriptionStore.getState();
		expect(state.pipeline.status).toBe("done");
		expect(state.pipeline.steps.proofread?.status).toBe("done");
		expect(state.pipeline.steps.bilingual?.status).toBe("done");
		expect(state.pipeline.steps.smartMarkers?.status).toBe("done");
		// Defaults are restored after run: proofread & smartMarkers stay on, bilingual resets off.
		expect(state.postActions.proofread).toBe(true);
		expect(state.postActions.bilingual).toBe(false);
		expect(state.postActions.smartMarkers).toBe(true);
		// Language preference is preserved.
		expect(state.postActions.bilingualTarget).toBe("ja");
	});

	it("picks up actions toggled on while an earlier post-action is still running", async () => {
		const doc = makeDoc(["a1"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });

		const proofreadGate = deferred();
		transcribeMocks.transcribeAsset.mockResolvedValueOnce(transcriptFor("a1"));
		postActionMocks.runCaptionProofread.mockImplementationOnce(async () => {
			await proofreadGate.promise;
			return 0;
		});
		postActionMocks.runSmartMarkersAnalysis.mockResolvedValueOnce({
			totalMarkers: 1,
			fingerprint: "test",
		});

		useTranscriptionStore.getState().sync(doc);
		// Turn off smartMarkers before start, then re-enable while proofread is in flight.
		useTranscriptionStore.getState().togglePostAction("smartMarkers");
		const req = useTranscriptionStore.getState().request("a1");
		await req;

		// While proofread is in flight, opt into smartMarkers too.
		useTranscriptionStore.getState().togglePostAction("smartMarkers");
		proofreadGate.release();
		await whenTranscriptionIdle();

		expect(postActionMocks.runCaptionProofread).toHaveBeenCalledTimes(1);
		expect(postActionMocks.runSmartMarkersAnalysis).toHaveBeenCalledTimes(1);
	});

	it("reports interrupted marker analysis as failed instead of complete", async () => {
		const doc = makeDoc(["a1"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });
		transcribeMocks.transcribeAsset.mockResolvedValueOnce(transcriptFor("a1"));
		postActionMocks.runSmartMarkersAnalysis.mockRejectedValueOnce(new TranscriptChangedError());
		const request = useTranscriptionStore.getState().request("a1");
		useTranscriptionStore.getState().togglePostAction("proofread");
		await request;
		await whenTranscriptionIdle();
		expect(useTranscriptionStore.getState().pipeline).toMatchObject({
			status: "error",
			stepProgress: null,
			steps: { smartMarkers: { status: "failed" } },
		});
	});

	it("continues remaining steps when one post-action fails and records error status", async () => {
		const doc = makeDoc(["a1"]);
		useProjectStore.setState({ projectId: doc.project.id, document: doc, status: "ready" });

		transcribeMocks.transcribeAsset.mockResolvedValueOnce(transcriptFor("a1"));
		postActionMocks.runCaptionProofread.mockRejectedValueOnce(new Error("LLM offline"));
		postActionMocks.runSmartMarkersAnalysis.mockResolvedValueOnce({
			totalMarkers: 1,
			fingerprint: "test",
		});

		useTranscriptionStore.getState().sync(doc);

		await useTranscriptionStore.getState().request("a1");
		await whenTranscriptionIdle();

		const state = useTranscriptionStore.getState();
		expect(state.pipeline.status).toBe("error");
		expect(state.pipeline.steps.proofread).toEqual({ status: "failed", error: "LLM offline" });
		expect(state.pipeline.steps.smartMarkers).toEqual({ status: "done" });
		expect(toastMocks.error).toHaveBeenCalled();
	});
});
