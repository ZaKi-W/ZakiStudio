import { afterEach, expect, it, vi } from "vitest";
import {
	captionTranslationUnits,
	getCaptionSettings,
	patchCaptionSettings,
	putCaptionTranslation,
} from "../captions";
import { createEmptyDocument } from "../schema";
import { useProjectStore } from "../store/projectStore";
import {
	runCaptionBilingualTranslation,
	runSmartMarkersAnalysis,
	TranscriptChangedError,
} from "./postActions";

const bridge = vi.hoisted(() => ({
	translateCaptions: vi.fn(),
	analyzeSmartMarkers: vi.fn(),
	save: vi.fn(),
}));
vi.mock("@/native/client", () => ({ nativeBridgeClient: { aiEdition: bridge } }));

function setup() {
	const doc = createEmptyDocument({ projectId: "p", title: "test" });
	doc.timeline.clips = [
		{
			id: "c",
			assetId: "a",
			sourceStartSec: 0,
			sourceEndSec: 5,
			timelineStartSec: 0,
			timelineEndSec: 5,
			wordRefs: [],
			origin: "user",
			reason: "",
		},
	];
	doc.transcripts = [
		{
			assetId: "a",
			language: "en",
			words: [],
			segments: [{ id: "s", kind: "speech", text: "Hello", startSec: 0, endSec: 1, wordIds: [] }],
		},
	];
	useProjectStore.setState({ document: doc });
	const id = captionTranslationUnits(doc.transcripts[0])[0].id;
	bridge.translateCaptions.mockResolvedValue({ success: true, segments: { [id]: "Bonjour" } });
	bridge.save.mockImplementation(async (document) => ({ success: true, document }));
	return { doc, id };
}

afterEach(() => {
	useProjectStore.setState({ document: null });
	vi.clearAllMocks();
});

it.each([
	"edited",
	"removed",
	"translated",
])("discards a late translation when the source was %s", async (change) => {
	const { doc, id } = setup();
	const result = runCaptionBilingualTranslation("fr", "p");
	const latest = structuredClone(doc);
	if (change === "edited") latest.transcripts[0].segments[0].text = "Bye";
	if (change === "removed") latest.transcripts = [];
	useProjectStore.setState({
		document:
			change === "translated"
				? putCaptionTranslation(latest, {
						language: "fr",
						label: "Français",
						assetId: "a",
						segments: { [id]: "Salut" },
					})
				: latest,
	});
	await expect(result).rejects.toBeInstanceOf(TranscriptChangedError);
	expect(bridge.save).not.toHaveBeenCalled();
});

it.each([
	"bilingual",
	"preserve",
] as const)("respects the requested translation display mode %s", async (mode) => {
	const { doc } = setup();
	useProjectStore.setState({ document: patchCaptionSettings(doc, { translationOnly: true }) });
	await runCaptionBilingualTranslation("fr", "p", undefined, mode);
	expect(getCaptionSettings(useProjectStore.getState().document)).toMatchObject({
		language: "fr",
		enabled: true,
		translationOnly: mode === "preserve",
	});
});

it("signals interruption when captions change during marker analysis", async () => {
	const { doc } = setup();
	bridge.analyzeSmartMarkers.mockResolvedValue({ markers: [] });
	const result = runSmartMarkersAnalysis("p");
	const latest = structuredClone(doc);
	latest.transcripts[0].segments[0].text = "Bye";
	useProjectStore.setState({ document: latest });
	await expect(result).rejects.toBeInstanceOf(TranscriptChangedError);
	expect(bridge.save).not.toHaveBeenCalled();
});
