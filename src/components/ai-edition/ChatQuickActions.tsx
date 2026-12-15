// Empty-state quick-action cards for a connected AI chat session.
// Gives the user one-click editing starters instead of a blank dead-end prompt.

import { FastForward, FileText, Scissors, Sparkles, Wand2, ZoomIn } from "lucide-react";
import { useScopedT } from "@/contexts/I18nContext";
import styles from "./NewEditorShell.module.css";

interface ChatQuickActionsProps {
	providerLabel: string;
	disabled?: boolean;
	onSelectPrompt: (prompt: string) => void;
}

const QUICK_ACTION_ITEMS = [
	{ id: "packageVideo", Icon: Wand2 },
	{ id: "trimSilences", Icon: Scissors },
	{ id: "smartZoom", Icon: ZoomIn },
	{ id: "speedUp", Icon: FastForward },
	{ id: "analyzeTimeline", Icon: FileText },
] as const;

export function ChatQuickActions({
	providerLabel,
	disabled,
	onSelectPrompt,
}: ChatQuickActionsProps) {
	const t = useScopedT("editor");

	return (
		<div className={styles.quickActions}>
			<div className={styles.quickActionsHead}>
				<div className={styles.quickActionsBadge}>
					<Sparkles size={12} aria-hidden="true" />
					<span>{providerLabel}</span>
				</div>
				<h3 className={styles.quickActionsTitle}>{t("chat.quickActions.title")}</h3>
				<p className={styles.quickActionsSubtitle}>{t("chat.quickActions.subtitle")}</p>
			</div>

			<div className={styles.quickActionsGrid}>
				{QUICK_ACTION_ITEMS.map(({ id, Icon }) => {
					const prompt = t(`chat.quickActions.${id}Prompt`);
					return (
						<button
							key={id}
							type="button"
							className={styles.quickActionCard}
							disabled={disabled}
							onClick={() => onSelectPrompt(prompt)}
						>
							<span className={styles.quickActionIcon} aria-hidden="true">
								<Icon size={14} />
							</span>
							<span className={styles.quickActionBody}>
								<span className={styles.quickActionLabel}>{t(`chat.quickActions.${id}Label`)}</span>
								<span className={styles.quickActionDesc}>{t(`chat.quickActions.${id}Desc`)}</span>
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
