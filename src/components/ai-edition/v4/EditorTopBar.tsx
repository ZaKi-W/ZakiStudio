import {
	Download,
	FolderOpen,
	FolderPlus,
	PanelLeft,
	Redo2,
	Save,
	Settings,
	Square,
	Undo2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useScopedT } from "@/contexts/I18nContext";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import styles from "./EditorShellV4.module.css";
import { GlobalModelSwitcher } from "./GlobalModelSwitcher";
import { GlobalTranscriptionProgress } from "./GlobalTranscriptionProgress";

export type EditorMode = "media" | "edit" | "vfx";

export interface TopBarActions {
	openProject: () => void;
	record: () => void;
	newProject: () => void;
	save: () => void;
	undo: () => void;
	redo: () => void;
	export: () => void;
	openSettings: () => void;
	openProviderSettings?: () => void;
	renameProject: (title: string) => void;
	toggleChat: () => void;
}

interface EditorTopBarProps {
	mode: EditorMode;
	onModeChange: (mode: EditorMode) => void;
	projectTitle: string | null;
	dirty: boolean;
	canUndo: boolean;
	canRedo: boolean;
	canExport: boolean;
	chatOpen: boolean;
	actions: TopBarActions;
	/** Optional override for the single primary export button (used by VFX mode
	 *  to show live export progress + cancel without duplicating the button). */
	exportState?: {
		exporting: boolean;
		percent: number;
		onCancel: () => void;
	};
}

const MODES: Array<{ id: EditorMode; labelKey: string }> = [
	{ id: "media", labelKey: "topbar.modes.media" },
	{ id: "edit", labelKey: "topbar.modes.edit" },
	{ id: "vfx", labelKey: "topbar.modes.vfx" },
];

export function EditorTopBar({
	mode,
	onModeChange,
	projectTitle,
	dirty,
	canUndo,
	canRedo,
	canExport,
	chatOpen,
	actions,
	exportState,
}: EditorTopBarProps) {
	const t = useScopedT("editor");
	const showModelSwitcher = useLlmStore((s) => s.showModelSwitcher);
	const [projectMenuOpen, setProjectMenuOpen] = useState(false);

	// Transcription actions need the provider state even when the picker is hidden.
	const refresh = useLlmStore((s) => s.refresh);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	// ponytail: the left side panel only renders in "edit" mode (see
	// NewEditorShell body), so its toggle is meaningless in Media —
	// hide the button (and its separator) there to keep the topbar honest.
	const showChatToggle = mode === "edit";
	return (
		<header className={styles.topbar}>
			{/* Fixed-width slot: the toggle is Edit-only, and .topbarLead holds its
			    space in the other modes so nothing to the right moves. */}
			<span className={styles.topbarLead}>
				{showChatToggle ? (
					<>
						<button
							type="button"
							className={`${styles.iconBtn}${chatOpen ? ` ${styles.on}` : ""}`}
							title={t("topbar.toggleChatPanel")}
							aria-label={t("topbar.toggleChatPanel")}
							aria-pressed={chatOpen}
							onClick={actions.toggleChat}
						>
							<PanelLeft size={17} />
						</button>
						<span className={styles.sep} aria-hidden />
					</>
				) : null}
			</span>
			<ProjectNameField title={projectTitle} onRename={actions.renameProject} />
			<Popover open={projectMenuOpen} onOpenChange={setProjectMenuOpen}>
				<PopoverTrigger asChild>
					<button
						type="button"
						className={styles.iconBtn}
						title={t("topbar.openProject")}
						aria-label={t("topbar.openProject")}
					>
						<FolderOpen size={16} />
					</button>
				</PopoverTrigger>
				<PopoverContent
					align="start"
					sideOffset={6}
					animated={false}
					className="w-auto border-0 bg-transparent p-0 shadow-none"
				>
					<div className={styles.aspectRatioMenu} style={{ width: 176 }}>
						<button
							type="button"
							className={styles.aspectRatioItem}
							onClick={() => {
								setProjectMenuOpen(false);
								actions.openProject();
							}}
						>
							<FolderOpen size={14} />
							<span>{t("topbar.openProject")}</span>
						</button>
						<button
							type="button"
							className={styles.aspectRatioItem}
							onClick={() => {
								setProjectMenuOpen(false);
								actions.newProject();
							}}
						>
							<FolderPlus size={14} />
							<span>{t("topbar.newProject")}</span>
						</button>
					</div>
				</PopoverContent>
			</Popover>
			<button
				type="button"
				className={styles.iconBtn}
				title={`${t("topbar.saveProject")} (${dirty ? t("topbar.unsaved") : t("topbar.saved")})`}
				aria-label={t("topbar.saveProject")}
				onClick={actions.save}
				style={{ position: "relative" }}
			>
				<Save size={16} />
				{dirty ? (
					<span
						aria-hidden
						style={{
							position: "absolute",
							top: 5,
							right: 5,
							width: 6,
							height: 6,
							borderRadius: "50%",
							background: "var(--warn)",
						}}
					/>
				) : null}
			</button>
			<span className={styles.sep} aria-hidden />
			<button
				type="button"
				className={styles.iconBtn}
				title={t("topbar.undo")}
				aria-label={t("topbar.undo")}
				disabled={!canUndo}
				onClick={actions.undo}
			>
				<Undo2 size={16} />
			</button>
			<button
				type="button"
				className={styles.iconBtn}
				title={t("topbar.redo")}
				aria-label={t("topbar.redo")}
				disabled={!canRedo}
				onClick={actions.redo}
			>
				<Redo2 size={16} />
			</button>

			<div className={styles.modeSwitch}>
				<div style={{ display: "contents" }} role="tablist" aria-label={t("topbar.editorMode")}>
					{MODES.map((m) => (
						<button
							key={m.id}
							type="button"
							role="tab"
							aria-selected={mode === m.id}
							// Feeds the hidden bold copy that reserves the selected width — see
							// .modeSwitch button::before.
							data-label={t(m.labelKey)}
							onClick={() => onModeChange(m.id)}
						>
							<span className={styles.modeLabel}>{t(m.labelKey)}</span>
						</button>
					))}
				</div>
				<button type="button" data-label={t("topbar.modes.rec")} onClick={actions.record}>
					<span className={styles.modeLabel}>{t("topbar.modes.rec")}</span>
				</button>
			</div>

			{showModelSwitcher && (
				<GlobalModelSwitcher
					onOpenProviderSettings={actions.openProviderSettings ?? actions.openSettings}
				/>
			)}
			<GlobalTranscriptionProgress
				onOpenProviderSettings={actions.openProviderSettings ?? actions.openSettings}
			/>

			<button
				type="button"
				className={styles.iconBtn}
				title={t("topbar.settings")}
				aria-label={t("topbar.settings")}
				onClick={actions.openSettings}
			>
				<Settings size={16} />
			</button>
			{exportState?.exporting ? (
				<button
					type="button"
					className={styles.exportBtn}
					style={{
						background: "var(--danger-soft)",
						color: "var(--danger)",
						border: "1px solid color-mix(in srgb, var(--danger) 40%, transparent)",
					}}
					title="停止导出"
					aria-label="停止导出"
					onClick={exportState.onCancel}
				>
					<Square size={11} fill="currentColor" />
					停止导出 {exportState.percent}%
				</button>
			) : (
				<button
					type="button"
					className={styles.exportBtn}
					title={t("topbar.export")}
					aria-label={t("topbar.export")}
					onClick={actions.export}
					disabled={!canExport}
				>
					<Download size={15} />
					{t("topbar.export")}
				</button>
			)}
		</header>
	);
}

function ProjectNameField({
	title,
	onRename,
}: {
	title: string | null;
	onRename: (title: string) => void;
}) {
	const t = useScopedT("editor");
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(title ?? "");

	const startEditing = () => {
		setDraft(title ?? "");
		setEditing(true);
	};

	const commit = () => {
		setEditing(false);
		const next = draft.trim();
		if (next) onRename(next);
	};

	if (editing) {
		return (
			<input
				className={styles.projectNameInput}
				autoFocus
				value={draft}
				onFocus={(e) => e.currentTarget.select()}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={commit}
				onKeyDown={(e) => {
					if (e.key === "Enter") {
						e.preventDefault();
						commit();
					} else if (e.key === "Escape") {
						setEditing(false);
					}
				}}
			/>
		);
	}

	return (
		<button
			type="button"
			className={`${styles.ghostBtn} ${styles.projectNameBtn}`}
			aria-label={t("topbar.renameProject")}
			// The label is truncated to keep the slot fixed, so the full name has to
			// stay reachable on hover.
			title={title ?? undefined}
			disabled={!title}
			onClick={startEditing}
		>
			<span className={styles.projectNameLabel}>{title ?? t("topbar.noProject")}</span>
		</button>
	);
}
