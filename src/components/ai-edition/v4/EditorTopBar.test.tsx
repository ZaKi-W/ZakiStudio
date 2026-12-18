// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// ProjectNameField is a private helper inside EditorTopBar, so reach it through
// the public topbar instead. The translator echoes keys; assertions read better
// against keys than against prose that drifts with copy edits.
vi.mock("@/contexts/I18nContext", () => ({
	useI18n: () => ({ locale: "en", setLocale: () => undefined }),
	useScopedT: () => (key: string) => key,
}));

import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import { EditorTopBar } from "./EditorTopBar";

const noop = () => undefined;

function renderTopBar(
	projectTitle: string | null,
	opts?: { canUndo?: boolean; canRedo?: boolean },
) {
	const onRecord = vi.fn();
	const onRename = vi.fn();
	const onUndo = vi.fn();
	const onRedo = vi.fn();
	const onOpenSettings = vi.fn();
	render(
		<EditorTopBar
			mode="edit"
			onModeChange={noop}
			projectTitle={projectTitle}
			dirty={false}
			canUndo={opts?.canUndo ?? false}
			canRedo={opts?.canRedo ?? false}
			canExport={false}
			chatOpen={false}
			actions={{
				record: onRecord,
				openProject: noop,
				newProject: noop,
				save: noop,
				undo: onUndo,
				redo: onRedo,
				export: noop,
				openSettings: onOpenSettings,
				renameProject: onRename,
				toggleChat: noop,
			}}
		/>,
	);
	return { onRecord, onRename, onUndo, onRedo, onOpenSettings };
}

describe("ProjectNameField (issue #180)", () => {
	it("does not render ZakiStudio branding in the studio top bar", () => {
		renderTopBar("Demo Project");
		expect(screen.queryByText("ZakiStudio")).not.toBeInTheDocument();
	});

	it("renders the project title on the button", () => {
		renderTopBar("Demo Project");
		expect(screen.getByRole("button", { name: "topbar.renameProject" })).toHaveTextContent(
			"Demo Project",
		);
	});

	it("shows a placeholder and is disabled when no project is loaded", () => {
		renderTopBar(null);
		const button = screen.getByRole("button", { name: "topbar.renameProject" });
		expect(button).toBeDisabled();
		expect(button).toHaveTextContent("topbar.noProject");
	});

	it("swaps to an input pre-filled with the title on click and selects it", () => {
		renderTopBar("Demo Project");
		fireEvent.click(screen.getByRole("button", { name: "topbar.renameProject" }));
		const input = screen.getByRole("textbox") as HTMLInputElement;
		expect(input.value).toBe("Demo Project");
		// The text is selected on focus, so a keystroke replaces the whole title.
		fireEvent.change(input, { target: { value: "Renamed" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(input).not.toBeInTheDocument();
	});

	it("commits a typed title on Enter via onRename", () => {
		const { onRename } = renderTopBar("Demo Project");
		fireEvent.click(screen.getByRole("button", { name: "topbar.renameProject" }));
		const input = screen.getByRole("textbox");
		fireEvent.change(input, { target: { value: "Renamed" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onRename).toHaveBeenCalledWith("Renamed");
	});

	it("commits on blur when the title was edited", () => {
		const { onRename } = renderTopBar("Demo Project");
		fireEvent.click(screen.getByRole("button", { name: "topbar.renameProject" }));
		const input = screen.getByRole("textbox");
		fireEvent.change(input, { target: { value: "Blurred rename" } });
		fireEvent.blur(input);
		expect(onRename).toHaveBeenCalledWith("Blurred rename");
	});

	it("rejects an empty / whitespace-only rename", () => {
		const { onRename } = renderTopBar("Demo Project");
		fireEvent.click(screen.getByRole("button", { name: "topbar.renameProject" }));
		const input = screen.getByRole("textbox");
		fireEvent.change(input, { target: { value: "   " } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onRename).not.toHaveBeenCalled();
	});

	it("cancels on Escape without calling onRename", () => {
		const { onRename } = renderTopBar("Demo Project");
		fireEvent.click(screen.getByRole("button", { name: "topbar.renameProject" }));
		const input = screen.getByRole("textbox");
		fireEvent.change(input, { target: { value: "Half-typed" } });
		fireEvent.keyDown(input, { key: "Escape" });
		expect(onRename).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "topbar.renameProject" })).toHaveTextContent(
			"Demo Project",
		);
	});

	it("keeps the rename button in the no-drag region (regression for #180)", () => {
		// The pre-fix button used `style={{ all: "unset" }}` which clobbered the
		// topbar's `-webkit-app-region: no-drag` rule. In the Electron build the
		// button then becomes a window-drag handle and the click never fires the
		// onClick handler. The CSS module class must keep the no-drag property.
		renderTopBar("Demo Project");
		const button = screen.getByRole("button", { name: "topbar.renameProject" });
		// jsdom doesn't honour `-webkit-app-region`, so assert the marker
		// indirectly via the inline-style rule we removed: the pre-fix button
		// had `all: unset`; if any element still has it, the regression is back.
		expect(button.getAttribute("style") ?? "").not.toMatch(/all\s*:\s*unset/);
	});

	it("omits the redundant record button and language switcher from the top bar", () => {
		renderTopBar("Demo Project");
		expect(screen.queryByRole("button", { name: "topbar.recordScreen" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "topbar.changeLanguage" })).not.toBeInTheDocument();
	});

	it("renders undo and redo buttons wired to availability and action callbacks", () => {
		const { onUndo, onRedo } = renderTopBar("Demo Project", { canUndo: true, canRedo: false });
		const undoBtn = screen.getByRole("button", { name: "topbar.undo" });
		const redoBtn = screen.getByRole("button", { name: "topbar.redo" });
		expect(undoBtn).toBeEnabled();
		expect(redoBtn).toBeDisabled();

		fireEvent.click(undoBtn);
		expect(onUndo).toHaveBeenCalledTimes(1);
		expect(onRedo).not.toHaveBeenCalled();
	});

	it("opens settings when the settings button is clicked", () => {
		const { onOpenSettings } = renderTopBar("Demo Project");
		fireEvent.click(screen.getByRole("button", { name: "topbar.settings" }));
		expect(onOpenSettings).toHaveBeenCalledTimes(1);
	});
});

it("opens recording as an action rather than switching the editor tab", () => {
	const { onRecord } = renderTopBar("Demo");
	expect(screen.getAllByRole("tab")).toHaveLength(2);
	fireEvent.click(screen.getByRole("button", { name: "topbar.modes.rec" }));
	expect(onRecord).toHaveBeenCalledOnce();
});

it("disables export when there is no visible timeline content", () => {
	renderTopBar("Demo");
	expect(screen.getByRole("button", { name: "topbar.export" })).toBeDisabled();
});

it("hides the model picker by default and honors the advanced setting", () => {
	renderTopBar("Demo");
	expect(screen.queryByTestId("global-model-switcher")).not.toBeInTheDocument();
	act(() => useLlmStore.getState().setShowModelSwitcher(true));
	expect(screen.getByTestId("global-model-switcher")).toBeInTheDocument();
	act(() => useLlmStore.getState().setShowModelSwitcher(false));
	expect(screen.queryByTestId("global-model-switcher")).not.toBeInTheDocument();
});
