// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/contexts/I18nContext";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { TransportBar } from "./TransportBar";

vi.mock("@/native/client", () => ({
	nativeBridgeClient: { aiEdition: {} },
}));

const clips = [
	{
		id: "clip_a",
		assetId: "asset_1",
		sourceStartSec: 0,
		sourceEndSec: 30,
		timelineStartSec: 0,
		timelineEndSec: 30,
		wordRefs: [],
		origin: "user" as const,
		reason: "",
	},
];

const noop = vi.fn();

describe("TransportBar reads the playhead from the store", () => {
	beforeEach(() => {
		useProjectStore.setState({ currentTimeSec: 0 });
	});

	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	it("updates the timecode on a store write, with no parent re-render", () => {
		let parentRenders = 0;
		let transportCommits = 0;
		function Parent() {
			parentRenders++;
			return (
				<Profiler id="transport" onRender={() => transportCommits++}>
					<TransportBar
						playing={false}
						overrideTimeSec={null}
						clips={clips}
						onTogglePlay={noop}
						onPrevClip={noop}
						onNextClip={noop}
						onSeek={noop}
					/>
				</Profiler>
			);
		}

		render(
			<I18nProvider>
				<Parent />
			</I18nProvider>,
		);
		const rendersAfterMount = parentRenders;
		const commitsAfterMount = transportCommits;
		expect(screen.getByText("0:00.0")).toBeInTheDocument();

		act(() => {
			useProjectStore.getState().setCurrentTime(12.3);
		});

		expect(screen.getByText("0:12.3")).toBeInTheDocument();
		expect(parentRenders).toBe(rendersAfterMount);
		expect(transportCommits).toBe(commitsAfterMount);
	});

	it("prefers the live scrub override over the store value", () => {
		useProjectStore.setState({ currentTimeSec: 12.3 });
		render(
			<I18nProvider>
				<TransportBar
					playing={false}
					overrideTimeSec={4.5}
					clips={clips}
					onTogglePlay={noop}
					onPrevClip={noop}
					onNextClip={noop}
					onSeek={noop}
				/>
			</I18nProvider>,
		);
		expect(screen.getByText("0:04.5")).toBeInTheDocument();
	});
});
