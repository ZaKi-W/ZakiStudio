import { Check, ChevronDown, Loader2, Settings2, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useScopedT } from "@/contexts/I18nContext";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import { nativeBridgeClient } from "@/native/client";
import type { AiEditionLlmConfig } from "@/native/contracts";
import { PROVIDER_DEFINITIONS } from "../../../../electron/ai-edition/provider-registry";
import styles from "./EditorShellV4.module.css";

interface GlobalModelSwitcherProps {
	onOpenProviderSettings: () => void;
}

type ModelRole = "primary" | "fast";

export function GlobalModelSwitcher({ onOpenProviderSettings }: GlobalModelSwitcherProps) {
	const t = useScopedT("editor");
	const snapshot = useLlmStore((s) => s.snapshot);
	const refresh = useLlmStore((s) => s.refresh);
	const setConfig = useLlmStore((s) => s.setConfig);

	const [open, setOpen] = useState(false);
	const [role, setRole] = useState<ModelRole>("primary");
	const [switching, setSwitching] = useState(false);
	const [catalog, setCatalog] = useState<{ key: string; models: string[] } | null>(null);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const activeConfig = snapshot?.config ?? null;
	const activeProviderId = activeConfig?.provider ?? null;
	const activeDef = useMemo(
		() => PROVIDER_DEFINITIONS.find((d) => d.id === activeProviderId) ?? null,
		[activeProviderId],
	);

	const connectedDefs = useMemo(() => {
		const connected = new Set(snapshot?.connectedProviders ?? []);
		return PROVIDER_DEFINITIONS.filter((d) => connected.has(d.id));
	}, [snapshot]);

	const executablePath = activeConfig?.executablePath;
	const catalogKey = JSON.stringify([activeProviderId, executablePath, activeConfig?.baseUrl]);
	const modelsLoading = open && !!activeProviderId && catalog?.key !== catalogKey;
	useEffect(() => {
		if (open) void refresh();
	}, [open, refresh]);

	useEffect(() => {
		setCatalog(null);
		if (!open || !activeProviderId) return;
		let cancelled = false;
		void nativeBridgeClient.aiEdition
			.llmListProviderModels(activeProviderId, executablePath)
			.then(({ models }) => {
				if (!cancelled) setCatalog({ key: catalogKey, models: models ?? [] });
			})
			.catch(() => {
				if (!cancelled) setCatalog({ key: catalogKey, models: [] });
			});
		return () => {
			cancelled = true;
		};
	}, [open, activeProviderId, executablePath, catalogKey]);

	const modelOptions = useMemo(() => {
		const list: string[] = [];
		const push = (m?: string) => {
			const trimmed = m?.trim();
			if (trimmed && !list.includes(trimmed)) list.push(trimmed);
		};
		push(activeConfig?.model);
		push(activeConfig?.proofreadModel);
		push(activeDef?.defaultModel);
		if (catalog?.key === catalogKey) for (const m of catalog.models) push(m);
		return list;
	}, [
		activeConfig?.model,
		activeConfig?.proofreadModel,
		activeDef?.defaultModel,
		catalog,
		catalogKey,
	]);

	const handleSelectProvider = async (providerId: string) => {
		if (switching || providerId === activeProviderId) return;
		const def = PROVIDER_DEFINITIONS.find((d) => d.id === providerId);
		if (!def) return;
		const summary = snapshot?.credentialSummary.find((c) => c.providerId === providerId);
		const saved = snapshot?.providerConfigs?.[def.id];
		const nextConfig: AiEditionLlmConfig = {
			provider: def.id,
			model: def.defaultModel,
			...saved,
			baseUrl: saved?.baseUrl ?? def.baseUrl,
			executablePath: saved?.executablePath ?? summary?.executablePath ?? undefined,
			allowAgentEdits: activeConfig?.allowAgentEdits,
		};
		if (
			(def.authKind !== "local-cli" && !nextConfig.model.trim()) ||
			(def.requiresBaseUrl && !nextConfig.baseUrl?.trim())
		) {
			setOpen(false);
			onOpenProviderSettings();
			return;
		}
		setSwitching(true);
		try {
			await setConfig(nextConfig);
			toast.success(
				t("topbar.modelSwitched", {
					provider: def.label,
					model: nextConfig.model,
				}),
			);
		} catch (err) {
			toast.error(t("topbar.modelSwitchFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setSwitching(false);
		}
	};

	const handleSelectModel = async (model: string | null) => {
		if (!activeConfig || switching) return;
		if (role === "primary") {
			const trimmed = model?.trim();
			if (!trimmed || trimmed === activeConfig.model) return;
			setSwitching(true);
			try {
				await setConfig({ ...activeConfig, model: trimmed });
				setOpen(false);
			} catch (err) {
				toast.error(t("topbar.modelSwitchFailed"), {
					description: err instanceof Error ? err.message : String(err),
				});
			} finally {
				setSwitching(false);
			}
			return;
		}

		const nextFast = model?.trim() || undefined;
		const currentFast = activeConfig.proofreadModel?.trim() || undefined;
		if (nextFast === currentFast) return;
		setSwitching(true);
		try {
			await setConfig({ ...activeConfig, proofreadModel: nextFast });
			setOpen(false);
		} catch (err) {
			toast.error(t("topbar.modelSwitchFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setSwitching(false);
		}
	};

	const isConnected = Boolean(
		activeProviderId &&
			(snapshot?.connectedProviders.includes(activeProviderId) ||
				snapshot?.credentialSummary.some((c) => c.providerId === activeProviderId && c.connected)),
	);
	const displayModel = activeConfig?.model ?? "";
	const fastModel = activeConfig?.proofreadModel?.trim() || null;
	const tooltipText = activeConfig
		? [
				`${t("topbar.primaryModelLabel")} (${t("topbar.primaryModelHint")}): ${activeConfig.model}`,
				`${t("topbar.fastModelLabel")} (${t("topbar.fastModelHint")}): ${fastModel ?? t("topbar.followPrimaryShort")}`,
			].join("\n")
		: t("topbar.aiModelUnconfigured");

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					className={`${styles.modelSwitcherBtn}${isConnected ? ` ${styles.modelSwitcherConnected}` : ""}`}
					title={tooltipText}
					aria-label={t("topbar.aiModel")}
					data-testid="global-model-switcher"
				>
					<span className={styles.modelSwitcherDot} aria-hidden />
					<span className={styles.modelSwitcherText}>
						{activeConfig ? (
							<span className={styles.modelSwitcherName}>{displayModel}</span>
						) : (
							<span>{t("topbar.aiModelUnconfigured")}</span>
						)}
					</span>
					<ChevronDown size={11} aria-hidden className={styles.modelSwitcherChevron} />
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={6}
				className={styles.modelPopover}
				data-testid="global-model-popover"
			>
				{activeConfig ? (
					<>
						<div className={styles.modelRoleRow}>
							<div className={styles.modelRoleTabs} role="tablist" aria-label={t("topbar.aiModel")}>
								<button
									type="button"
									role="tab"
									aria-selected={role === "primary"}
									title={t("topbar.primaryModelHint")}
									className={`${styles.modelRoleTab}${
										role === "primary" ? ` ${styles.modelRoleTabActive}` : ""
									}`}
									onClick={() => setRole("primary")}
								>
									{t("topbar.primaryModelLabel")}
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={role === "fast"}
									title={t("topbar.fastModelHint")}
									className={`${styles.modelRoleTab}${
										role === "fast" ? ` ${styles.modelRoleTabActive}` : ""
									}`}
									onClick={() => setRole("fast")}
								>
									{t("topbar.fastModelLabel")}
								</button>
							</div>
							{switching || modelsLoading ? (
								<Loader2 size={12} className="animate-spin" style={{ color: "var(--muted)" }} />
							) : null}
						</div>

						{connectedDefs.length > 1 ? (
							<div className={styles.modelProviderPills}>
								{connectedDefs.map((def) => {
									const isActive = def.id === activeProviderId;
									return (
										<button
											key={def.id}
											type="button"
											disabled={switching}
											className={`${styles.modelProviderPill}${
												isActive ? ` ${styles.modelProviderPillActive}` : ""
											}`}
											onClick={() => void handleSelectProvider(def.id)}
										>
											{def.label.replace(/\s*API$/i, "")}
										</button>
									);
								})}
							</div>
						) : null}

						<div className={styles.modelOptionList}>
							{role === "fast" ? (
								<button
									type="button"
									disabled={switching}
									className={`${styles.modelOptionItem}${
										!fastModel ? ` ${styles.modelOptionItemActive}` : ""
									}`}
									onClick={() => void handleSelectModel(null)}
								>
									<span className={styles.modelOptionName}>{t("topbar.followPrimaryModel")}</span>
									{!fastModel ? <Check size={12} aria-hidden /> : null}
								</button>
							) : null}
							{modelOptions.map((model) => {
								const isCurrent =
									role === "primary" ? model === activeConfig.model : model === fastModel;
								const isOtherFast = role === "primary" && model === fastModel;
								return (
									<button
										key={model}
										type="button"
										disabled={switching}
										className={`${styles.modelOptionItem}${
											isCurrent ? ` ${styles.modelOptionItemActive}` : ""
										}`}
										onClick={() => void handleSelectModel(model)}
									>
										<span className={styles.modelOptionName}>{model}</span>
										<span className={styles.modelOptionMeta}>
											{isOtherFast ? (
												<Zap size={11} aria-hidden style={{ color: "var(--muted)" }} />
											) : null}
											{isCurrent ? <Check size={12} aria-hidden /> : null}
										</span>
									</button>
								);
							})}
						</div>
					</>
				) : (
					<div className={styles.modelPopoverEmpty}>{t("topbar.aiModelEmptyHint")}</div>
				)}

				<div className={styles.modelPopoverFooter}>
					<button
						type="button"
						className={styles.modelManageBtn}
						onClick={() => {
							setOpen(false);
							onOpenProviderSettings();
						}}
					>
						<Settings2 size={12} aria-hidden />
						<span>{t("topbar.manageAiProviders")}</span>
					</button>
				</div>
			</PopoverContent>
		</Popover>
	);
}
