import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LlmConfigStore } from "./llm-config-store";

vi.mock("electron", () => ({ safeStorage: {} }));

it("remembers a legacy custom provider across switches and restarts, without caching failed writes", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "llm-config-"));
	const custom = { provider: "openai-compatible", model: "custom", baseUrl: "https://example.org" };
	const other = { provider: "openai", model: "gpt-4o" };
	let store: LlmConfigStore;
	try {
		await writeFile(path.join(dir, "llm-config.json"), JSON.stringify(custom));
		await new LlmConfigStore(dir).setConfig(other);
		store = new LlmConfigStore(dir);
		expect(store.getProviderConfigs()[custom.provider]).toEqual(custom);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
	await expect(store.setConfig(custom)).rejects.toThrow();
	expect(store.getConfig()).toEqual(other);
});
