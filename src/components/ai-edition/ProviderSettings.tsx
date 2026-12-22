import { AlertCircle, Check, Loader2, RefreshCw, Terminal, Unplug, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useScopedT } from "@/contexts/I18nContext";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import { nativeBridgeClient } from "@/native/client";
import type { AiEditionLlmConfig, AiEditionLlmSnapshot } from "@/native/contracts";
import {
	getReasoningEffortLabel,
	getReasoningEffortOptions,
	PROVIDER_DEFINITIONS,
	type ProviderDefinition,
} from "../../../electron/ai-edition/provider-registry";
import { ModalShell } from "./Modals";
import styles from "./NewEditorShell.module.css";

type Mode = "list" | "form";

interface ProviderSettingsProps {
	open: boolean;
	onClose: () => void;
	onActiveProviderChanged?: (providerId: string | null) => void;
}

export function ProviderSettings({
	open,
	onClose,
	onActiveProviderChanged,
}: ProviderSettingsProps) {
	const te = useScopedT("editor");
	const [snapshot, setSnapshot] = useState<AiEditionLlmSnapshot | null>(null);
	const [mode, setMode] = useState<Mode>("list");
	const [active, setActive] = useState<ProviderDefinition | null>(null);
	const [config, setConfig] = useState<AiEditionLlmConfig | null>(null);
	const [apiKey, setApiKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [probe, setProbe] = useState<AiEditionLlmSnapshot["credentialSummary"][number]>();
	const [rescanning, setRescanning] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const refreshSnapshot = useCallback(async (): Promise<AiEditionLlmSnapshot> => {
		try {
			const snap = await nativeBridgeClient.aiEdition.llmGetSnapshot();
			setSnapshot(snap);
			useLlmStore.setState({ snapshot: snap });

			return snap;
		} catch (err) {
			toast.error(te("providerSettings.loadFailed"), {
				description: err instanceof Error ? err.message : String(err),
			});
			throw err;
		}
	}, [te]);

	useEffect(() => {
		if (!open) return;
		void refreshSnapshot();
	}, [open, refreshSnapshot]);

	useEffect(() => {
		if (!open) {
			setMode("list");
			setActive(null);
			setApiKey("");
			setError(null);
		}
	}, [open]);

	const goBackToList = useCallback(() => {
		if (busy || rescanning) return;
		setMode("list");
		setActive(null);
		setApiKey("");
		setError(null);
	}, [busy, rescanning]);

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !busy) {
				if (mode === "form") goBackToList();
				else onClose();
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [open, busy, mode, onClose, goBackToList]);

	const openForm = (def: ProviderDefinition) => {
		setActive(def);
		setApiKey("");
		setError(null);
		setProbe(undefined);
		const existing =
			snapshot?.config?.provider === def.id ? snapshot.config : snapshot?.providerConfigs?.[def.id];
		setConfig({
			provider: def.id,
			model: existing?.model ?? def.defaultModel,
			proofreadModel: existing?.proofreadModel,
			baseUrl: existing?.baseUrl ?? def.baseUrl,
			executablePath: existing?.executablePath,
			reasoningEffort: existing?.reasoningEffort,
			allowAgentEdits: snapshot?.config?.allowAgentEdits,
		});
		setMode("form");
	};

	const close = () => {
		if (busy || rescanning) return;
		onClose();
		setMode("list");
		setActive(null);
		setApiKey("");
		setError(null);
	};

	const saveApiKey = async () => {
		if (!active || !config) return;
		setBusy(true);
		setError(null);
		try {
			if (apiKey.trim()) {
				const saved = await nativeBridgeClient.aiEdition.llmSetApiKey(active.id, apiKey.trim());
				if (!saved.success) throw new Error(saved.error);
				setApiKey("");
			}
			const result = await nativeBridgeClient.aiEdition.llmSetConfig({
				...config,
				executablePath: config.executablePath?.trim() || undefined,
			});
			if (!result.success) throw new Error(result.error);
			const snap = await refreshSnapshot();
			onActiveProviderChanged?.(snap?.config?.provider ?? null);
			toast.success(te("providerSettings.saved", { provider: active.label }));
			setMode("list");
			setActive(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const rescanLocalCli = async () => {
		if (!active || !config) return;
		setRescanning(true);
		setError(null);
		try {
			const snap = await nativeBridgeClient.aiEdition.llmGetSnapshot({
				probeCodexPath: config.executablePath?.trim() ?? "",
			});
			setProbe(snap.credentialSummary.find((c) => c.providerId === active.id));
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setRescanning(false);
		}
	};

	const disconnect = async () => {
		if (!active) return;
		setBusy(true);
		setError(null);
		try {
			const result = await nativeBridgeClient.aiEdition.llmDisconnect(active.id);
			const snap = result.snapshot ?? (await refreshSnapshot());
			onActiveProviderChanged?.(snap.config?.provider ?? null);
			toast.success(te("providerSettings.disconnected", { provider: active.label }));
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<ModalShell
			open={open}
			onClose={close}
			title={te("providerSettings.title")}
			subtitle={te("providerSettings.subtitle")}
			wide
		>
			{mode === "list" ? (
				<ProviderList
					connected={new Set(snapshot?.connectedProviders ?? [])}
					activeProvider={snapshot?.config?.provider ?? null}
					summaryById={
						new Map((snapshot?.credentialSummary ?? []).map((item) => [item.providerId, item]))
					}
					onPick={openForm}
				/>
			) : active ? (
				(() => {
					const summary =
						probe ?? snapshot?.credentialSummary.find((c) => c.providerId === active.id);
					return (
						<ProviderForm
							def={active}
							isConnected={summary?.connected ?? false}
							credentialKind={summary?.credentialKind ?? null}
							statusDetail={summary?.detail ?? null}
							detectedExecutablePath={summary?.executablePath ?? null}
							apiKey={apiKey}
							setApiKey={setApiKey}
							config={config}
							setConfig={setConfig}
							busy={busy || rescanning}
							rescanning={rescanning}
							error={error}
							onBack={goBackToList}
							onSave={saveApiKey}
							onDisconnect={disconnect}
							onRescan={rescanLocalCli}
							listProviderModels={nativeBridgeClient.aiEdition.llmListProviderModels}
						/>
					);
				})()
			) : null}
		</ModalShell>
	);
}

function ProviderList({
	connected,
	activeProvider,
	summaryById,
	onPick,
}: {
	connected: Set<string>;
	activeProvider: string | null;
	summaryById: Map<
		string,
		{
			detail?: string;
			executablePath?: string | null;
		}
	>;
	onPick: (def: ProviderDefinition) => void;
}) {
	const te = useScopedT("editor");
	const localProviders = PROVIDER_DEFINITIONS.filter((d) => d.authKind === "local-cli");
	const cloudProviders = [...PROVIDER_DEFINITIONS.filter((d) => d.authKind === "api-key")].sort(
		(a, b) => Number(connected.has(b.id)) - Number(connected.has(a.id)),
	);

	const renderCard = (def: ProviderDefinition) => {
		const isConnected = connected.has(def.id);
		const isActive = def.id === activeProvider;
		const summary = summaryById.get(def.id);
		const subtitle =
			def.authKind === "local-cli"
				? (summary?.detail ?? (def.defaultModel || te("providerSettings.localCliDefaultModel")))
				: def.defaultModel || "—";

		return (
			<button
				key={def.id}
				type="button"
				className={`${styles.providerCard} ${isActive ? styles.active : ""} ${def.authKind === "local-cli" ? styles.providerCardFeatured : ""}`}
				onClick={() => onPick(def)}
			>
				<div className={styles.head}>
					<span className={styles.label}>{def.label}</span>
					{isConnected ? (
						<span className={`${styles.statusPill} ${styles.ready}`}>
							<Check size={10} />
							{te("providerSettings.pillConnected")}
						</span>
					) : def.authKind === "local-cli" ? (
						<span className={`${styles.statusPill} ${styles.idle}`}>
							<Terminal size={10} />
							{te("providerSettings.pillLocalCli")}
						</span>
					) : (
						<span className={`${styles.statusPill} ${styles.idle}`}>
							<KeyIcon />
							{te("providerSettings.pillApiKey")}
						</span>
					)}
				</div>
				<span className={styles.model}>{subtitle}</span>
			</button>
		);
	};

	return (
		<div className={styles.providerSections}>
			{localProviders.length > 0 ? (
				<section className={styles.providerSection}>
					<div className={styles.providerSectionTitle}>
						{te("providerSettings.sectionLocalCli")}
					</div>
					<div className={styles.providerGridSingle}>{localProviders.map(renderCard)}</div>
				</section>
			) : null}

			<section className={styles.providerSection}>
				<div className={styles.providerSectionTitle}>{te("providerSettings.sectionCloudApi")}</div>
				<div className={styles.providerGrid}>{cloudProviders.map(renderCard)}</div>
			</section>
		</div>
	);
}

function KeyIcon() {
	// tiny single-stroke "••• " icon as a span, avoids pulling in another lucide dep.
	return (
		<span
			aria-hidden
			style={{
				display: "inline-block",
				fontFamily: "var(--font-mono)",
				letterSpacing: "0.1em",
				fontSize: "11px",
			}}
		>
			•••
		</span>
	);
}

function ProviderForm({
	def,
	isConnected,
	credentialKind,
	statusDetail,
	detectedExecutablePath,
	apiKey,
	setApiKey,
	config,
	setConfig,
	busy,
	rescanning,
	error,
	onBack,
	onSave,
	onDisconnect,
	onRescan,
	listProviderModels,
}: {
	def: ProviderDefinition;
	isConnected: boolean;
	credentialKind: string | null;
	statusDetail: string | null;
	detectedExecutablePath: string | null;
	apiKey: string;
	setApiKey: (v: string) => void;
	config: AiEditionLlmConfig | null;
	setConfig: (c: AiEditionLlmConfig | null) => void;
	busy: boolean;
	rescanning: boolean;
	error: string | null;
	onBack: () => void;
	onSave: () => void;
	onDisconnect: () => void;
	onRescan: () => void;
	listProviderModels: (
		providerId: string,
		executablePath?: string,
	) => Promise<{ models: string[]; error?: string }>;
}) {
	const te = useScopedT("editor");
	const isLocalCli = def.authKind === "local-cli";
	const showBaseUrl = def.id === "openai-compatible" || Boolean(def.baseUrl);
	// Every provider exposes a live model list once connected: each hits its own
	// /models endpoint, or a probe call for MiniMax.
	const [modelOptions, setModelOptions] = useState<string[]>([]);
	const [modelsLoading, setModelsLoading] = useState(false);
	const [modelsError, setModelsError] = useState<string | null>(null);

	useEffect(() => {
		if (!isConnected) {
			setModelOptions([]);
			setModelsError(null);
			return;
		}
		let cancelled = false;
		setModelsLoading(true);
		setModelsError(null);
		void listProviderModels(def.id, detectedExecutablePath ?? undefined)
			.then((result) => {
				if (cancelled) return;
				setModelOptions(result.models);
				setModelsError(result.error ?? null);
			})
			.catch((err) => {
				if (cancelled) return;
				setModelOptions([]);
				setModelsError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setModelsLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [def.id, detectedExecutablePath, isConnected, listProviderModels]);

	const modelSelectable = modelOptions.length > 0;

	return (
		<div className={styles.providerForm}>
			<div className={styles.title}>
				<button
					type="button"
					className={styles.backBtn}
					onClick={onBack}
					disabled={busy}
					title={te("providerSettings.back")}
					aria-label={te("providerSettings.back")}
				>
					<X size={14} />
					{te("providerSettings.back")}
				</button>
				<h3>{def.label}</h3>
				{isConnected ? (
					<span className={`${styles.statusPill} ${styles.ready}`}>
						<Check size={10} />
						{te("providerSettings.pillConnected")}{" "}
						{credentialKind && credentialKind !== "api-key" ? `· ${credentialKind}` : ""}
					</span>
				) : (
					<span className={`${styles.statusPill} ${styles.idle}`}>
						{te("providerSettings.notConnected")}
					</span>
				)}
			</div>

			<Field
				label={te("providerSettings.modelLabel")}
				hint={
					modelSelectable
						? te("providerSettings.modelHintLive")
						: modelsError
							? te("providerSettings.modelHintError", { error: modelsError })
							: isConnected
								? te("providerSettings.modelHintLoading")
								: undefined
				}
			>
				{modelSelectable ? (
					<select
						value={config?.model ?? def.defaultModel}
						onChange={(e) =>
							setConfig({
								...(config ?? { provider: def.id, model: def.defaultModel }),
								model: e.target.value,
							})
						}
						disabled={busy}
					>
						{isLocalCli ? (
							<option value="">{te("providerSettings.localCliDefaultModel")}</option>
						) : null}
						{(config?.model ?? def.defaultModel) &&
						!modelOptions.includes(config?.model ?? def.defaultModel) ? (
							<option value={config?.model ?? def.defaultModel}>
								{te("providerSettings.modelSavedOption", {
									model: config?.model ?? def.defaultModel,
								})}
							</option>
						) : null}
						{modelOptions.map((modelSlug) => (
							<option key={modelSlug} value={modelSlug}>
								{modelSlug}
							</option>
						))}
					</select>
				) : (
					<input
						type="text"
						value={config?.model ?? def.defaultModel}
						placeholder={def.defaultModel}
						onChange={(e) =>
							setConfig({
								...(config ?? { provider: def.id, model: def.defaultModel }),
								model: e.target.value,
							})
						}
						disabled={busy}
					/>
				)}
				{modelsLoading ? (
					<span
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
							marginTop: 4,
							font: "500 10px var(--font-mono)",
							color: "var(--muted)",
							letterSpacing: "0.04em",
							textTransform: "uppercase",
						}}
					>
						<Loader2 size={10} className="animate-spin" />
						{te("providerSettings.loadingModels")}
					</span>
				) : null}
			</Field>

			{showBaseUrl ? (
				<Field
					label={te("providerSettings.baseUrlLabel")}
					hint={te("providerSettings.baseUrlHint")}
				>
					<input
						type="text"
						value={config?.baseUrl ?? def.baseUrl ?? ""}
						placeholder={def.baseUrl ?? "https://…"}
						onChange={(e) =>
							setConfig({
								...(config ?? { provider: def.id, model: def.defaultModel }),
								baseUrl: e.target.value || undefined,
							})
						}
						disabled={busy}
					/>
				</Field>
			) : null}

			<details>
				<summary className="cursor-pointer text-xs text-[var(--fg-2)]">
					{te("providerSettings.advanced")}
				</summary>
				<div className="mt-2 grid gap-2">
					<Field
						label={te("providerSettings.proofreadModelLabel")}
						hint={te("providerSettings.proofreadModelHint")}
					>
						{modelSelectable ? (
							<select
								value={config?.proofreadModel ?? ""}
								onChange={(e) =>
									setConfig({
										...(config ?? { provider: def.id, model: def.defaultModel }),
										proofreadModel: e.target.value || undefined,
									})
								}
								disabled={busy}
							>
								<option value="">{te("providerSettings.proofreadModelFollowPrimary")}</option>
								{config?.proofreadModel && !modelOptions.includes(config.proofreadModel) ? (
									<option value={config.proofreadModel}>
										{te("providerSettings.modelSavedOption", {
											model: config.proofreadModel,
										})}
									</option>
								) : null}
								{modelOptions.map((modelSlug) => (
									<option key={modelSlug} value={modelSlug}>
										{modelSlug}
									</option>
								))}
							</select>
						) : (
							<input
								type="text"
								value={config?.proofreadModel ?? ""}
								placeholder={te("providerSettings.proofreadModelPlaceholder")}
								onChange={(e) =>
									setConfig({
										...(config ?? { provider: def.id, model: def.defaultModel }),
										proofreadModel: e.target.value.trim() || undefined,
									})
								}
								disabled={busy}
							/>
						)}
					</Field>

					{def.supportsReasoningEffort ? (
						<Field label={te("providerSettings.reasoningEffortLabel")}>
							<select
								value={config?.reasoningEffort ?? "none"}
								onChange={(e) =>
									setConfig({
										...(config ?? { provider: def.id, model: def.defaultModel }),
										reasoningEffort: e.target.value,
									})
								}
								disabled={busy}
							>
								{getReasoningEffortOptions(def.id).map((r) => (
									<option key={r} value={r}>
										{getReasoningEffortLabel(def.id, r)}
									</option>
								))}
							</select>
						</Field>
					) : null}
				</div>
			</details>

			{isLocalCli ? (
				<>
					<Field
						label={
							def.id === "antigravity-cli"
								? "Antigravity CLI (agy)"
								: def.id === "codex-cli"
									? "Codex CLI (codex)"
									: te("providerSettings.localCliStatusLabel")
						}
						hint={detectedExecutablePath ?? undefined}
					>
						<div
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: 8,
								padding: "8px 10px",
								borderRadius: 8,
								border: "1px solid var(--border)",
								background: "var(--surface-2, rgba(255,255,255,0.03))",
								font: "500 12px var(--font-body)",
								color: "var(--fg-2)",
							}}
						>
							<span style={{ overflowWrap: "anywhere" }}>
								{statusDetail ??
									(isConnected
										? te("providerSettings.pillConnected")
										: te("providerSettings.notConnected"))}
							</span>
							<button
								type="button"
								className={`${styles.btn} ${styles.btnSecondary}`}
								onClick={onRescan}
								disabled={busy || rescanning}
								style={{ flexShrink: 0 }}
							>
								<RefreshCw size={12} className={rescanning ? "animate-spin" : undefined} />
								{te("providerSettings.localCliRescan")}
							</button>
						</div>
					</Field>

					<Field
						label={te("providerSettings.executablePathLabel")}
						hint={te("providerSettings.executablePathHint")}
					>
						<input
							type="text"
							value={config?.executablePath ?? ""}
							placeholder={
								detectedExecutablePath ?? (def.id === "antigravity-cli" ? "agy" : "codex")
							}
							onChange={(e) =>
								setConfig({
									...(config ?? { provider: def.id, model: def.defaultModel }),
									executablePath: e.target.value || undefined,
								})
							}
							disabled={busy}
						/>
					</Field>
				</>
			) : (
				<Field
					label={te("providerSettings.apiKeyLabel")}
					hint={isConnected ? te("providerSettings.apiKeyHintStored") : undefined}
				>
					<input
						type="password"
						value={apiKey}
						placeholder={isConnected ? "••••••" : "sk-…"}
						onChange={(e) => setApiKey(e.target.value)}
						disabled={busy}
					/>
				</Field>
			)}

			<Field
				label={te("providerSettings.projectEditsLabel")}
				hint={te("providerSettings.projectEditsHint")}
			>
				<label
					style={{
						display: "flex",
						alignItems: "center",
						gap: 8,
						font: "500 12px var(--font-body)",
						color: "var(--fg-2)",
						cursor: "pointer",
					}}
				>
					<input
						type="checkbox"
						checked={config?.allowAgentEdits !== false}
						disabled={busy}
						onChange={(e) =>
							setConfig({
								...(config ?? { provider: def.id, model: def.defaultModel }),
								allowAgentEdits: e.target.checked,
							})
						}
					/>
					{te("providerSettings.allowAgentEdits")}
				</label>
			</Field>

			{error ? (
				<p className={styles.errorRow}>
					<AlertCircle size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />
					{error}
				</p>
			) : null}

			<div className={styles.actions}>
				<div className={styles.actionsLeft}>
					{isConnected ? (
						<button
							type="button"
							className={`${styles.btn} ${styles.dangerBtn}`}
							onClick={onDisconnect}
							disabled={busy}
						>
							<Unplug size={14} />
							{te("providerSettings.disconnect")}
						</button>
					) : null}
				</div>
				<button
					type="button"
					className={`${styles.btn} ${styles.btnSecondary}`}
					onClick={onBack}
					disabled={busy}
				>
					{te("providerSettings.cancel")}
				</button>
				{isConnected || isLocalCli ? (
					<button
						type="button"
						className={`${styles.btn} ${styles.btnPrimary}`}
						onClick={onSave}
						disabled={busy || !config}
					>
						{busy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
						{isConnected ? te("providerSettings.saveAndUse") : te("providerSettings.save")}
					</button>
				) : (
					<button
						type="button"
						className={`${styles.btn} ${styles.btnPrimary}`}
						onClick={onSave}
						disabled={busy || !apiKey.trim() || !config}
					>
						{busy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
						{apiKey.trim() ? te("providerSettings.saveAndUse") : te("providerSettings.save")}
					</button>
				)}
			</div>
		</div>
	);
}

function Field({
	label,
	hint,
	children,
}: {
	label: string;
	hint?: string;
	children: React.ReactNode;
}) {
	return (
		<div className={styles.field}>
			<label>
				{label}
				{hint ? (
					<span
						style={{
							display: "block",
							font: "500 10px/1.2 var(--font-mono)",
							color: "var(--muted)",
							letterSpacing: "0.04em",
							textTransform: "uppercase",
							marginTop: 2,
						}}
					>
						{hint}
					</span>
				) : null}
			</label>
			{children}
		</div>
	);
}
