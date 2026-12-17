// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { assetSchema, createEmptyDocument } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import { useTranscriptionStore } from "@/lib/ai-edition/store/transcriptionStore";
import { MediaStage } from "./MediaStage";

vi.mock("@/contexts/I18nContext", () => ({ useScopedT: () => (key: string) => key }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const picker = vi.fn();
const asset = assetSchema.parse({ id: "a", kind: "video", label: "a.mp4", originalPath: "/a.mp4" });
const addAsset = vi.fn().mockResolvedValue(asset);
const request = vi.fn();

beforeEach(() => {
	vi.stubGlobal("electronAPI", { openVideoFilePicker: picker });
	const doc = createEmptyDocument({ title: "Project", projectId: "p" });
	doc.assets.push(asset);
	useProjectStore.setState({ projectId: "p", document: doc, addAsset });
	useTranscriptionStore.setState({ request });
	render(<MediaStage />);
});

afterEach(() => {
	cleanup();
	useProjectStore.setState(useProjectStore.getInitialState(), true);
	useTranscriptionStore.setState(useTranscriptionStore.getInitialState(), true);
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it("reports rejected files and add failures alongside successful imports", async () => {
	picker.mockResolvedValueOnce({
		success: true,
		files: [{ path: "/bad.mp4" }, { path: "blob:2", name: "ok.mov" }],
		rejectedNames: ["bad.txt"],
	});
	addAsset.mockRejectedValueOnce(new Error("read error"));
	await userEvent.click(screen.getByText("mediaStage.importMedia"));
	expect(addAsset).toHaveBeenCalledWith("blob:2", "ok.mov");
	expect(toast.success).toHaveBeenCalledWith("mediaStage.added");
	expect(toast.error).toHaveBeenCalledWith("mediaStage.couldNotAddAsset", {
		description: "bad.txt, bad.mp4: read error",
	});
});

it("reports an entirely rejected selection but stays quiet on cancellation", async () => {
	const button = screen.getByText("mediaStage.importMedia");
	picker.mockResolvedValueOnce({ success: false, canceled: true });
	await userEvent.click(button);
	expect(toast.error).not.toHaveBeenCalled();
	picker.mockResolvedValueOnce({ success: false, rejectedNames: ["bad.txt"] });
	await userEvent.click(button);
	expect(toast.error).toHaveBeenCalledWith("mediaStage.couldNotAddAsset", {
		description: "bad.txt",
	});
	expect(addAsset).not.toHaveBeenCalled();
});

it.each(["{Enter}", " "])("transcribes with %s without opening the asset", async (key) => {
	screen.getByRole("button", { name: "mediaStage.transcribe" }).focus();
	await userEvent.keyboard(key);
	expect(request).toHaveBeenCalledWith("a");
	expect(screen.queryByText("mediaStage.sourceTranscript")).toBeNull();
});
