import {
	Download,
	FolderOpen,
	FolderPlus,
	PanelLeft,
	Redo2,
	Save,
	Settings,
	Undo2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import styles from "./EditorShellV4.module.css";
import { GlobalModelSwitcher } from "./GlobalModelSwitcher";
import { GlobalTranscriptionProgress } from "./GlobalTranscriptionProgress";

export type EditorMode = "media" | "edit";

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
}

const MODES: Array<{ id: EditorMode; labelKey: string }> = [
	{ id: "media", labelKey: "topbar.modes.media" },
	{ id: "edit", labelKey: "topbar.modes.edit" },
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
}: EditorTopBarProps) {
	const t = useScopedT("editor");
	const showModelSwitcher = useLlmStore((s) => s.showModelSwitcher);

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
			<span className={styles.sep} aria-hidden />
			<button
				type="button"
				className={styles.iconBtn}
				title={t("topbar.openProject")}
				aria-label={t("topbar.openProject")}
				onClick={actions.openProject}
			>
				<FolderOpen size={16} />
			</button>
			<button
				type="button"
				className={styles.iconBtn}
				title={t("topbar.newProject")}
				aria-label={t("topbar.newProject")}
				onClick={actions.newProject}
			>
				<FolderPlus size={16} />
			</button>
			<button
				type="button"
				className={styles.iconBtn}
				title={t("topbar.saveProject")}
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
			<span className={styles.sep} aria-hidden />
			{/* Both states are always rendered, stacked in one grid cell, so the slot
			    keeps the width of the longer label and the bar doesn't twitch every
			    time the document goes dirty. The inactive one is visibility:hidden,
			    which also takes it out of the accessibility tree. */}
			<span className={styles.saved}>
				<span className={styles.savedState} data-on={!dirty}>
					<span className={styles.dot} aria-hidden />
					{t("topbar.saved")}
				</span>
				<span className={styles.savedState} data-on={dirty}>
					<span
						className={styles.dot}
						aria-hidden
						style={{ background: "var(--warn)", boxShadow: "0 0 0 3px var(--warn-soft)" }}
					/>
					{t("topbar.unsaved")}
				</span>
			</span>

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
