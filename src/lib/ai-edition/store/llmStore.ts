import { create } from "zustand";
import { nativeBridgeClient } from "@/native/client";
import type { AiEditionLlmConfig, AiEditionLlmSnapshot } from "@/native/contracts";

const SHOW_MODEL_SWITCHER = "zaki.showModelSwitcher";

function readShowModelSwitcher(): boolean {
	try {
		return (
			typeof localStorage !== "undefined" && localStorage.getItem(SHOW_MODEL_SWITCHER) === "true"
		);
	} catch {
		return false;
	}
}

function writeShowModelSwitcher(show: boolean): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(SHOW_MODEL_SWITCHER, String(show));
		}
	} catch {
		// Storage may be unavailable or full; keep the in-memory preference working.
	}
}

interface LlmStoreState {
	showModelSwitcher: boolean;
	setShowModelSwitcher: (show: boolean) => void;
	snapshot: AiEditionLlmSnapshot | null;
	refresh: () => Promise<AiEditionLlmSnapshot | null>;
	setConfig: (config: AiEditionLlmConfig) => Promise<void>;
}

export const useLlmStore = create<LlmStoreState>((set, get) => {
	let revision = 0;
	return {
		snapshot: null,
		showModelSwitcher: readShowModelSwitcher(),
		setShowModelSwitcher(show) {
			writeShowModelSwitcher(show);
			set({ showModelSwitcher: show });
		},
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
