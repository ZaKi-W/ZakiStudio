// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderSettings } from "./ProviderSettings";

const bridge = vi.hoisted(() => ({
	llmGetSnapshot: vi.fn(),
	llmSetConfig: vi.fn(),
	llmListProviderModels: vi.fn(),
}));
vi.mock("@/native/client", () => ({ nativeBridgeClient: { aiEdition: bridge } }));
vi.mock("@/contexts/I18nContext", () => {
	const translate = (key: string) => key;
	return { useScopedT: () => translate };
});
vi.mock("./Modals", () => ({ ModalShell: ({ children }: { children: ReactNode }) => children }));
afterEach(cleanup);

it("rescans a draft Codex path without committing it or replacing other draft fields", async () => {
	const saved = {
		config: { provider: "openai", model: "previous" },
		credentialSummary: [{ providerId: "codex-cli", detail: "Initial probe", connected: false }],
		connectedProviders: [],
	};
	bridge.llmGetSnapshot.mockResolvedValueOnce(saved).mockResolvedValueOnce({
		...saved,
		credentialSummary: [{ providerId: "codex-cli", detail: "Draft probe", connected: false }],
	});
	render(<ProviderSettings open onClose={vi.fn()} />);
	fireEvent.click(await screen.findByText("Initial probe"));
	const advanced = screen.getByText("providerSettings.advanced");
	expect(advanced.closest("details")?.open).toBe(false);
	fireEvent.click(advanced);
	expect(advanced.closest("details")?.open).toBe(true);
	fireEvent.change(screen.getByPlaceholderText("providerSettings.proofreadModelPlaceholder"), {
		target: { value: "draft-model" },
	});
	fireEvent.change(screen.getByPlaceholderText("codex"), { target: { value: "/draft/codex" } });
	fireEvent.click(screen.getByText("providerSettings.localCliRescan"));
	await screen.findByText("Draft probe");
	expect(bridge.llmGetSnapshot).toHaveBeenLastCalledWith({ probeCodexPath: "/draft/codex" });
	expect(bridge.llmSetConfig).not.toHaveBeenCalled();
	expect(screen.getByDisplayValue("draft-model")).toBeTruthy();
	expect(screen.getByDisplayValue("/draft/codex")).toBeTruthy();
});
