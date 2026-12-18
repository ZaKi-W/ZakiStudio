// @vitest-environment jsdom
// A camera-only (口播) take carries no cursor telemetry, so every cursor control
// in the editor would be a dead switch. These tests pin the three places that
// have to disappear for such a project — and pin that a screen project keeps
// them, because that is the regression that would actually hurt.

import "@testing-library/jest-dom";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/contexts/I18nContext";
import { LOCALE_STORAGE_KEY } from "@/i18n/config";
import type { AxcutDocument } from "@/lib/ai-edition/schema";
import { axcutSchemaVersion } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { AnimationPane } from "./RightPanes";
import { FloatingInspector } from "./v4/FloatingInspector";

vi.mock("@/native/client", () => ({
	nativeBridgeClient: { aiEdition: { save: vi.fn() } },
}));

function makeDoc(recordingMode?: "camera-only"): AxcutDocument {
	return {
		schemaVersion: axcutSchemaVersion,
		project: {
			id: "camera-only-ui",
			title: "Talk",
			createdAt: "2026-08-12T00:00:00.000Z",
			updatedAt: "2026-08-12T00:00:00.000Z",
			primaryAssetId: "a1",
		},
		assets: [
			{ id: "a1", kind: "video", label: "talk", originalPath: "/x.webm", cameraTrack: null },
		],
		timeline: {
			smartMarkers: [],
			clips: [],
			gaps: [],
			trimRanges: [],
			muteRanges: [],
			speedRanges: [],
			captionRanges: [],
		},
		annotations: [],
		zoomRanges: [],
		transcripts: [],
		transcript: null,
		legacyEditor: recordingMode ? { recordingMode } : null,
	};
}

function loadProject(recordingMode?: "camera-only") {
	useProjectStore.setState({ document: makeDoc(recordingMode) });
}

function renderInspector(facet: "effects" | "animation" = "effects") {
	return render(
		<I18nProvider>
			<FloatingInspector
				facet={facet}
				open
				onFacetChange={vi.fn()}
				onToggleOpen={vi.fn()}
				transcriptProps={{} as never}
				tl={{ selection: null, clearSelection: vi.fn(), clips: [], hasDoc: true } as never}
			/>
		</I18nProvider>,
	);
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem(LOCALE_STORAGE_KEY, "en");
});

afterEach(() => {
	cleanup();
	useProjectStore.setState({ document: null });
	localStorage.clear();
});

describe("camera-only editor hides cursor controls", () => {
	it("omits the cursor sub-tab in the motion inspector for camera-only projects", () => {
		loadProject("camera-only");
		renderInspector("animation");
		expect(screen.queryByRole("tab", { name: "Cursor" })).not.toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "Animation" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Video Effects" })).toBeInTheDocument();
	});

	it("keeps the cursor sub-tab for a screen project", () => {
		loadProject();
		renderInspector("animation");
		expect(screen.getByRole("tab", { name: "Cursor" })).toBeInTheDocument();
	});

	it("hides the cursor animation presets", () => {
		loadProject("camera-only");
		render(
			<I18nProvider>
				<AnimationPane />
			</I18nProvider>,
		);
		expect(screen.queryByText("Cursor animation style")).not.toBeInTheDocument();
		expect(screen.getByText("Screen animation style")).toBeInTheDocument();
	});

	it("keeps the cursor animation presets for a screen project", () => {
		loadProject();
		render(
			<I18nProvider>
				<AnimationPane />
			</I18nProvider>,
		);
		expect(screen.getByText("Cursor animation style")).toBeInTheDocument();
	});
});
