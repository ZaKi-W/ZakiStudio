// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import type { AiEditionLlmConfig } from "@/native/contracts";
import { GlobalModelSwitcher } from "./GlobalModelSwitcher";

const mocks = vi.hoisted(() => ({
	llmListProviderModels: vi.fn(),
	llmSetConfig: vi.fn(),
	llmGetSnapshot: vi.fn(),
}));
vi.mock("@/native/client", () => ({ nativeBridgeClient: { aiEdition: mocks } }));
vi.mock("@/contexts/I18nContext", () => ({ useScopedT: () => (key: string) => key }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const custom = { provider: "openai-compatible", model: "special", baseUrl: "https://example.org" };
beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe = vi.fn();
			unobserve = vi.fn();
			disconnect = vi.fn();
		},
	);
	let config: AiEditionLlmConfig = { provider: "openai", model: "first", allowAgentEdits: false };
	mocks.llmGetSnapshot.mockImplementation(async () => ({
		config,
		connectedProviders: ["openai", custom.provider, "codex-cli"],
		credentialSummary: [],
		providerConfigs: { [custom.provider]: custom },
	}));
	mocks.llmSetConfig.mockImplementation(async (next: AiEditionLlmConfig) => {
		config = next;
		return { success: true };
	});
	mocks.llmListProviderModels.mockResolvedValue({ models: ["second-only"] });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	useLlmStore.setState({ snapshot: null });
});

async function selectCustom() {
	await useLlmStore.getState().refresh();
	render(<GlobalModelSwitcher onOpenProviderSettings={vi.fn()} />);
	await screen.findByText("first");
	fireEvent.click(screen.getByTestId("global-model-switcher"));
	fireEvent.click(await screen.findByText("OpenAI Compatible"));
}

it("restores custom settings and discards late model lists from another provider", async () => {
	let resolve!: (data: { models: string[] }) => void;
	mocks.llmListProviderModels.mockImplementationOnce(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	await selectCustom();
	await screen.findByText("second-only");
	expect(mocks.llmSetConfig).toHaveBeenCalledWith({ ...custom, allowAgentEdits: false });
	await act(async () => resolve({ models: ["first-only"] }));
	expect(screen.queryByText("first-only")).toBeNull();
	expect(screen.getByText("second-only")).toBeTruthy();
});

it("does not report success after a failed configuration write", async () => {
	mocks.llmSetConfig.mockResolvedValueOnce({ success: false, error: "disk error" });
	await selectCustom();
	await waitFor(() => expect(toast.error).toHaveBeenCalled());
	expect(toast.error).toHaveBeenCalledWith("topbar.modelSwitchFailed", {
		description: "disk error",
	});
	expect(toast.success).not.toHaveBeenCalled();
});

it("lets local Codex choose its own default model", async () => {
	const settings = vi.fn();
	await useLlmStore.getState().refresh();
	render(<GlobalModelSwitcher onOpenProviderSettings={settings} />);
	await screen.findByText("first");
	fireEvent.click(screen.getByTestId("global-model-switcher"));
	fireEvent.click(await screen.findByText("Codex CLI (Local)"));
	await waitFor(() =>
		expect(mocks.llmSetConfig).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "codex-cli", model: "" }),
		),
	);
	expect(settings).not.toHaveBeenCalled();
});
