// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTranscriptionStore } from "@/lib/ai-edition/store/transcriptionStore";
import { GlobalTranscriptionProgress } from "./GlobalTranscriptionProgress";

vi.mock("@/contexts/I18nContext", () => ({
	useScopedT: () => (key: string) => key,
}));

const llmMockState = vi.hoisted(() => ({
	config: { provider: "openai", model: "gpt-4o" } as { provider: string; model: string } | null,
}));

vi.mock("@/lib/ai-edition/store/llmStore", () => ({
	useLlmStore: (
		selector: (s: { snapshot: { config: { provider: string; model: string } | null } }) => unknown,
	) => selector({ snapshot: { config: llmMockState.config } }),
}));

describe("GlobalTranscriptionProgress", () => {
	beforeEach(() => {
		llmMockState.config = { provider: "openai", model: "gpt-4o" };
		useTranscriptionStore.getState().reset();
	});

	it("renders nothing when no transcription or post-action is active", () => {
		const { container } = render(<GlobalTranscriptionProgress onOpenProviderSettings={vi.fn()} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("displays percentage progress in the topbar pill with proofread and smartMarkers enabled by default when AI is configured", () => {
		useTranscriptionStore.setState({
			projectId: "p1",
			batchCompleted: 0,
			jobs: {
				asset_1: {
					status: "running",
					phase: "transcribing",
					progress: { completedSec: 42, totalSec: 100 },
					language: "auto",
					manual: true,
				},
			},
		});

		render(<GlobalTranscriptionProgress onOpenProviderSettings={vi.fn()} />);

		const trigger = screen.getByTestId("global-transcription-progress");
		expect(trigger).toHaveTextContent("42%");
		expect(screen.getByTestId("transcription-armed-count")).toHaveTextContent("+2");

		// Click the loading pill to open the post-action popover.
		fireEvent.click(trigger);

		const proofread = screen.getByTestId("post-action-proofread");
		const bilingual = screen.getByTestId("post-action-bilingual");
		const smartMarkers = screen.getByTestId("post-action-smartMarkers");

		// Proofread and smartMarkers default to checked when AI is configured; bilingual defaults off.
		expect(proofread).toHaveAttribute("aria-checked", "true");
		expect(bilingual).toHaveAttribute("aria-checked", "false");
		expect(smartMarkers).toHaveAttribute("aria-checked", "true");

		// User can opt into bilingual and toggle defaults off/on.
		fireEvent.click(bilingual);
		expect(bilingual).toHaveAttribute("aria-checked", "true");
		expect(screen.getByTestId("transcription-armed-count")).toHaveTextContent("+3");

		fireEvent.click(proofread);
		expect(proofread).toHaveAttribute("aria-checked", "false");
		expect(screen.getByTestId("transcription-armed-count")).toHaveTextContent("+2");

		// Target language selector appears once bilingual is checked.
		const langSelect = screen.getByTestId("bilingual-target-select") as HTMLSelectElement;
		fireEvent.change(langSelect, { target: { value: "zh" } });
		expect(useTranscriptionStore.getState().postActions.bilingualTarget).toBe("zh");
	});

	it("hides armed badge and disables AI post-actions when no AI provider is configured", () => {
		llmMockState.config = null;
		useTranscriptionStore.setState({
			projectId: "p1",
			batchCompleted: 0,
			jobs: {
				asset_1: {
					status: "running",
					phase: "transcribing",
					progress: { completedSec: 50, totalSec: 100 },
					language: "auto",
					manual: true,
				},
			},
		});

		render(<GlobalTranscriptionProgress onOpenProviderSettings={vi.fn()} />);

		expect(screen.queryByTestId("transcription-armed-count")).not.toBeInTheDocument();
		fireEvent.click(screen.getByTestId("global-transcription-progress"));

		expect(screen.getByTestId("post-action-proofread")).toBeDisabled();
		expect(screen.getByTestId("post-action-proofread")).toHaveAttribute("aria-checked", "false");
		expect(screen.getByTestId("post-action-smartMarkers")).toBeDisabled();
		expect(screen.getByTestId("post-action-smartMarkers")).toHaveAttribute("aria-checked", "false");
		expect(screen.getByText("topbar.transcriptionNeedAiProvider")).toBeInTheDocument();
	});

	it("keeps the current action visible ahead of queued jobs and locks skipped steps", () => {
		useTranscriptionStore.setState({
			jobs: { next: { status: "queued", language: "auto", manual: true } },
			postActions: { ...useTranscriptionStore.getState().postActions, bilingual: true },
			pipeline: {
				status: "running",
				activeStep: "bilingual",
				stepProgress: 35,
				steps: { bilingual: { status: "running" } },
			},
		});
		render(<GlobalTranscriptionProgress onOpenProviderSettings={vi.fn()} />);
		const trigger = screen.getByTestId("global-transcription-progress");
		expect(trigger).toHaveTextContent("topbar.postAction.bilingual 35%");
		fireEvent.click(trigger);
		expect(screen.getByTestId("post-action-proofread")).toBeDisabled();
		expect(screen.getByTestId("post-action-bilingual")).toBeDisabled();
		expect(screen.getByTestId("post-action-smartMarkers")).toBeEnabled();
	});

	it("starts the next batch with a closed popover after the pill disappears", () => {
		const jobs = { first: { status: "running", language: "auto", manual: true } } as const;
		useTranscriptionStore.setState({ jobs });
		render(<GlobalTranscriptionProgress onOpenProviderSettings={vi.fn()} />);
		fireEvent.click(screen.getByTestId("global-transcription-progress"));
		expect(screen.getByTestId("global-transcription-popover")).toBeInTheDocument();

		act(() => useTranscriptionStore.setState({ jobs: {} }));
		act(() => useTranscriptionStore.setState({ jobs }));
		expect(screen.getByTestId("global-transcription-progress")).toHaveAttribute(
			"aria-expanded",
			"false",
		);
		expect(screen.queryByTestId("global-transcription-popover")).not.toBeInTheDocument();
	});
});
