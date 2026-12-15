// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SourceSelector } from "./SourceSelector";

vi.mock("@/contexts/I18nContext", () => ({
	useScopedT: (namespace: string) => {
		if (namespace === "common") {
			return (key: string) => {
				if (key === "actions.cancel") return "Cancel";
				if (key === "actions.close") return "Close";
				if (key === "actions.share") return "Share";
				if (key === "actions.reload") return "Reload";
				return key;
			};
		}

		if (namespace === "dialogs") {
			return (key: string) => {
				if (key === "permissions.screenRecording.openSettings") return "Open System Settings";
				return key;
			};
		}

		return (key: string, vars?: Record<string, string>) => {
			if (key === "sourceSelector.loading") return "Loading sources...";
			if (key === "sourceSelector.emptyTitle") return "No screens or windows found";
			if (key === "sourceSelector.emptyDescription") {
				return "If you just granted screen recording permission, reload this picker. On macOS you may need to reopen ZakiStudio.";
			}
			if (key === "sourceSelector.loadFailedDescription") {
				return "ZakiStudio could not load capture sources. Reload this picker and try again.";
			}
			if (key === "sourceSelector.screens") return `Screens (${vars?.count ?? "0"})`;
			if (key === "sourceSelector.windows") return `Windows (${vars?.count ?? "0"})`;
			return key;
		};
	},
}));

describe("SourceSelector", () => {
	beforeEach(() => {
		window.electronAPI = {
			...window.electronAPI,
			getSources: vi.fn().mockResolvedValue([]),
			selectSource: vi.fn(),
			openScreenRecordingSettings: vi.fn().mockResolvedValue({ success: true }),
		} as typeof window.electronAPI;
	});

	it("shows a retry state when no capture sources are available", async () => {
		render(<SourceSelector />);

		await screen.findByText("No screens or windows found");
		expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
	});

	it("reloads capture sources from the empty state", async () => {
		const getSources = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{
					id: "screen:1:0",
					name: "Display 1",
					thumbnail: "data:image/png;base64,abc",
					display_id: "1",
					appIcon: null,
				},
			]);
		window.electronAPI = {
			...window.electronAPI,
			getSources,
			selectSource: vi.fn(),
		} as typeof window.electronAPI;

		render(<SourceSelector />);

		await screen.findByText("No screens or windows found");
		fireEvent.click(screen.getByRole("button", { name: "Reload" }));

		await waitFor(() => {
			expect(screen.getByText("Display 1")).toBeInTheDocument();
		});
		expect(getSources).toHaveBeenCalledTimes(2);
	});

	it("allows closing from the empty state via close button, cancel button, and Escape", async () => {
		const closeSpy = vi.spyOn(window, "close").mockImplementation(() => undefined);
		render(<SourceSelector />);

		await screen.findByText("No screens or windows found");
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		fireEvent.keyDown(window, { key: "Escape" });

		expect(closeSpy).toHaveBeenCalledTimes(3);
		closeSpy.mockRestore();
	});

	it("opens screen recording settings from the empty state", async () => {
		render(<SourceSelector />);

		await screen.findByText("No screens or windows found");
		fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }));

		expect(window.electronAPI.openScreenRecordingSettings).toHaveBeenCalledTimes(1);
	});

	it("shows only screens without window tabs when preferredSourceKind=screen", async () => {
		window.history.replaceState({}, "", "/?preferredSourceKind=screen");
		const getSources = vi.fn().mockResolvedValue([
			{
				id: "screen:1:0",
				name: "Display 1",
				thumbnail: "data:image/png;base64,abc",
				display_id: "1",
				appIcon: null,
			},
			{
				id: "screen:2:0",
				name: "Display 2",
				thumbnail: "data:image/png;base64,def",
				display_id: "2",
				appIcon: null,
			},
		]);
		window.electronAPI = {
			...window.electronAPI,
			getSources,
			selectSource: vi.fn(),
		} as typeof window.electronAPI;

		render(<SourceSelector />);

		await screen.findByText("Display 1");
		expect(screen.getByText("Display 2")).toBeInTheDocument();
		expect(screen.getByText("Screens (2)")).toBeInTheDocument();
		expect(screen.queryByRole("tab")).not.toBeInTheDocument();
		expect(getSources).toHaveBeenCalledWith(
			expect.objectContaining({ types: ["screen"], fetchWindowIcons: false }),
		);
		window.history.replaceState({}, "", "/");
	});

	it("shows only windows without screen tabs when preferredSourceKind=window", async () => {
		window.history.replaceState({}, "", "/?preferredSourceKind=window");
		const getSources = vi.fn().mockResolvedValue([
			{
				id: "window:10:0",
				name: "Browser",
				thumbnail: "data:image/png;base64,abc",
				display_id: "1",
				appIcon: null,
			},
		]);
		window.electronAPI = {
			...window.electronAPI,
			getSources,
			selectSource: vi.fn(),
		} as typeof window.electronAPI;

		render(<SourceSelector />);

		await screen.findByText("Browser");
		expect(screen.getByText("Windows (1)")).toBeInTheDocument();
		expect(screen.queryByRole("tab")).not.toBeInTheDocument();
		expect(getSources).toHaveBeenCalledWith(
			expect.objectContaining({ types: ["window"], fetchWindowIcons: true }),
		);
		window.history.replaceState({}, "", "/");
	});
});
