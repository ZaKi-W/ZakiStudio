import { create } from "zustand";
import { nativeBridgeClient } from "@/native/client";
import type { AiEditionLlmConfig, AiEditionLlmSnapshot } from "@/native/contracts";

interface LlmStoreState {
	snapshot: AiEditionLlmSnapshot | null;
	refresh: () => Promise<AiEditionLlmSnapshot | null>;
	setConfig: (config: AiEditionLlmConfig) => Promise<void>;
}

export const useLlmStore = create<LlmStoreState>((set, get) => {
	let revision = 0;
	return {
		snapshot: null,
		async refresh() {
			const request = ++revision;
			try {
				const snapshot = await nativeBridgeClient.aiEdition.llmGetSnapshot();
				if (request === revision) set({ snapshot });
				return get().snapshot;
			} catch {
				return null;
			}
		},
		async setConfig(config) {
			const result = await nativeBridgeClient.aiEdition.llmSetConfig(config);
			if (!result.success) throw new Error(result.error);
			const snapshot = get().snapshot;
			if (snapshot) {
				set({
					snapshot: {
						...snapshot,
						config,
						providerConfigs: { ...snapshot.providerConfigs, [config.provider]: config },
					},
				});
			}
			await get().refresh();
		},
	};
});
