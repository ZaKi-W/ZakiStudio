// @vitest-environment jsdom
import "@testing-library/jest-dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/contexts/I18nContext";
import { NewProjectModal } from "./Modals";

function renderWithI18n(ui: ReactElement) {
	return render(<I18nProvider>{ui}</I18nProvider>);
}

describe("NewProjectModal starting points", () => {
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	it("offers only the two wired starting points", () => {
		renderWithI18n(
			<NewProjectModal onRecord={vi.fn()} open={true} onClose={vi.fn()} onCreate={vi.fn()} />,
		);

		expect(screen.getByText(/import media/i)).toBeInTheDocument();
		expect(screen.getByText(/screen recording/i)).toBeInTheDocument();
		expect(screen.queryByText(/blank project/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/from template/i)).not.toBeInTheDocument();
	});

	it("creates with the import starting point by default", () => {
		const onCreate = vi.fn();
		renderWithI18n(
			<NewProjectModal onRecord={vi.fn()} open={true} onClose={vi.fn()} onCreate={onCreate} />,
		);

		fireEvent.click(screen.getByRole("button", { name: /create project/i }));

		expect(onCreate).toHaveBeenCalledWith("Untitled project");
	});

	it("opens recording without creating an empty project", () => {
		const onCreate = vi.fn();
		const onRecord = vi.fn();
		renderWithI18n(
			<NewProjectModal open onClose={vi.fn()} onCreate={onCreate} onRecord={onRecord} />,
		);
		fireEvent.click(screen.getByText(/screen recording/i));
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /^rec$/i }));
		expect(onRecord).toHaveBeenCalledOnce();
		expect(onCreate).not.toHaveBeenCalled();
	});
});
