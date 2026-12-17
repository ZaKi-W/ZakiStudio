import { useState } from "react";
import { toast } from "sonner";
import { useScopedT } from "@/contexts/I18nContext";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";

export function useMediaImport() {
	const t = useScopedT("editor");
	const projectId = useProjectStore((s) => s.projectId);
	const addAsset = useProjectStore((s) => s.addAsset);
	const [busy, setBusy] = useState(false);

	async function handleImport() {
		if (!projectId) {
			toast.error(t("mediaStage.openProjectFirst"));
			return;
		}
		setBusy(true);
		try {
			const picker = await window.electronAPI?.openVideoFilePicker({ multi: true });
			if (picker?.canceled) return;
			const failed = [...(picker?.rejectedNames ?? [])];
			const files = picker?.success
				? (picker.files ?? (picker.path ? [{ path: picker.path, name: picker.name }] : []))
				: [];
			const added: string[] = [];
			for (const file of files) {
				if (useProjectStore.getState().projectId !== projectId) return;
				const label = file.name || file.path.split(/[\\/]/).pop() || file.path;
				try {
					if (await addAsset(file.path, label)) added.push(label);
					else failed.push(label);
				} catch (err) {
					failed.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (added.length === 1) {
				toast.success(t("mediaStage.added", { label: added[0] }));
			} else if (added.length > 1) {
				toast.success(t("mediaStage.addedBatch", { count: added.length }));
			}
			if (failed.length || !files.length) {
				toast.error(t("mediaStage.couldNotAddAsset"), { description: failed.join(", ") });
			}
		} catch (err) {
			toast.error(t("mediaStage.couldNotAddAsset"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setBusy(false);
		}
	}

	return { projectId, busy, handleImport };
}
