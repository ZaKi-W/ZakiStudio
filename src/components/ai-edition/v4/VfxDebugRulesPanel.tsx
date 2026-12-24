import {
	AlertTriangle,
	Check,
	History,
	Loader2,
	Plus,
	RotateCcw,
	Save,
	Trash2,
	Undo2,
} from "lucide-react";
import { useState } from "react";
import type { VfxLiveRule, VfxStylePreset } from "@/lib/ai-edition/store/vfxStylePresets";
import styles from "./VfxPackagingStage.module.css";

interface VfxDebugRulesPanelProps {
	widthPx: number;
	preset: VfxStylePreset | null;
	rules: VfxLiveRule[];
	evaluating: boolean;
	lastNote: string | null;
	dirty: boolean;
	canBackfillFromChat: boolean;
	onBackfillFromChat: () => void;
	onChangeRules: (next: VfxLiveRule[]) => void;
	onReset: () => void;
	onSaveToPreset: (newPresetName?: string) => void;
}

const CONFLICT_COLORS = [
	{ border: "rgba(245, 158, 11, 0.58)", bg: "rgba(245, 158, 11, 0.11)", fg: "#fbbf24" }, // #1 Amber
	{ border: "rgba(244, 63, 94, 0.58)", bg: "rgba(244, 63, 94, 0.11)", fg: "#fb7185" }, // #2 Rose
	{ border: "rgba(56, 189, 248, 0.58)", bg: "rgba(56, 189, 248, 0.11)", fg: "#38bdf8" }, // #3 Sky
	{ border: "rgba(168, 85, 247, 0.58)", bg: "rgba(168, 85, 247, 0.11)", fg: "#c084fc" }, // #4 Violet
] as const;

function getConflictPalette(group: number) {
	return CONFLICT_COLORS[(Math.max(1, group) - 1) % CONFLICT_COLORS.length];
}

/**
 * Drops stale `conflictGroup` flags whenever a group has fewer than 2 active
 * (non-removed) rules remaining after manual edits/deletions.
 */
function pruneResolvedConflicts(rules: VfxLiveRule[]): VfxLiveRule[] {
	const counts = new Map<number, number>();
	for (const r of rules) {
		if (r.status !== "removed" && r.conflictGroup) {
			counts.set(r.conflictGroup, (counts.get(r.conflictGroup) ?? 0) + 1);
		}
	}
	return rules.map((r) => {
		if (!r.conflictGroup) return r;
		if (r.status === "removed" || (counts.get(r.conflictGroup) ?? 0) < 2) {
			const { conflictGroup: _drop, ...rest } = r;
			return rest;
		}
		return r;
	});
}

export function VfxDebugRulesPanel({
	widthPx,
	preset,
	rules,
	evaluating,
	lastNote,
	dirty,
	canBackfillFromChat,
	onBackfillFromChat,
	onChangeRules,
	onReset,
	onSaveToPreset,
}: VfxDebugRulesPanelProps) {
	const [editingId, setEditingId] = useState<string | null>(null);
	const [draftText, setDraftText] = useState("");
	const [newName, setNewName] = useState("");

	const activeConflictGroups = new Set(
		rules
			.filter((r) => r.status !== "removed" && r.conflictGroup)
			.map((r) => r.conflictGroup as number),
	);

	const handleToggleRemove = (rule: VfxLiveRule) => {
		if (rule.status === "added") {
			// Removing a temporary added rule drops it cleanly
			onChangeRules(pruneResolvedConflicts(rules.filter((r) => r.id !== rule.id)));
			return;
		}
		const nextStatus = rule.status === "removed" ? "existing" : "removed";
		onChangeRules(
			pruneResolvedConflicts(
				rules.map((r) => (r.id === rule.id ? { ...r, status: nextStatus } : r)),
			),
		);
	};

	const handleStartEdit = (rule: VfxLiveRule) => {
		setEditingId(rule.id);
		setDraftText(rule.text);
	};

	const handleCommitEdit = (id: string) => {
		const trimmed = draftText.trim();
		setEditingId(null);
		if (!trimmed) return;
		onChangeRules(rules.map((r) => (r.id === id ? { ...r, text: trimmed } : r)));
	};

	const handleAddManualRule = () => {
		const id = `manual-${Date.now().toString(36)}`;
		const nextRule: VfxLiveRule = {
			id,
			text: "",
			status: "added",
			reason: "手动添加",
		};
		onChangeRules([...rules, nextRule]);
		setEditingId(id);
		setDraftText("");
	};

	const survivingCount = rules.filter((r) => r.status !== "removed" && r.text.trim()).length;

	return (
		<aside className={styles.rulesPane} style={{ width: widthPx }} aria-label="风格调试规则面板">
			<div className={styles.rulesHeader}>
				<div className={styles.rulesTitleGroup}>
					<span className={styles.rulesTitle}>
						{preset ? `规则 · ${preset.name}` : "规则 · 自由调试"}
					</span>
					{evaluating ? (
						<span className={styles.rulesEvalBadge}>
							<Loader2 size={10} className="animate-spin" />
							判定中
						</span>
					) : activeConflictGroups.size > 0 ? (
						<span className={styles.rulesConflictBadge}>
							<AlertTriangle size={10} />
							{activeConflictGroups.size} 组冲突
						</span>
					) : null}
				</div>

				<div className={styles.railHeaderActions}>
					<button
						type="button"
						className={styles.ghostBtn}
						disabled={!canBackfillFromChat || evaluating}
						title="读取当前会话的全部历史修改指令，由大模型去噪汇总并补录到规则面板"
						onClick={onBackfillFromChat}
					>
						<History size={11} />
						补录对话
					</button>
					<button
						type="button"
						className={styles.ghostIconBtn}
						title="手动添加一条规则"
						aria-label="手动添加一条规则"
						onClick={handleAddManualRule}
					>
						<Plus size={13} />
					</button>
				</div>
			</div>

			{lastNote ? <div className={styles.rulesNoteBar}>{lastNote}</div> : null}

			<div className={styles.rulesList}>
				{rules.length === 0 ? (
					<div className={styles.rulesEmpty}>
						<p>当前还没有规则。</p>
						<p>在左侧正常对话调整特效，大模型会自动判断并沉淀有价值的风格规则到这里。</p>
					</div>
				) : (
					rules.map((rule) => {
						const isRemoved = rule.status === "removed";
						const isAdded = rule.status === "added";
						const conflictStyle =
							!isRemoved && rule.conflictGroup ? getConflictPalette(rule.conflictGroup) : null;
						const isEditing = editingId === rule.id;

						return (
							<div
								key={rule.id}
								className={`${styles.ruleCard}${isRemoved ? ` ${styles.ruleCardRemoved}` : ""}${isAdded && !conflictStyle ? ` ${styles.ruleCardAdded}` : ""}`}
								style={
									conflictStyle
										? {
												borderColor: conflictStyle.border,
												background: conflictStyle.bg,
											}
										: undefined
								}
							>
								<div className={styles.ruleCardTop}>
									<div className={styles.ruleBadges}>
										{conflictStyle && rule.conflictGroup ? (
											<span
												className={styles.ruleTag}
												style={{
													color: conflictStyle.fg,
													borderColor: conflictStyle.border,
													background: conflictStyle.bg,
												}}
											>
												冲突 #{rule.conflictGroup}
											</span>
										) : null}
										{isAdded ? <span className={styles.ruleTagAdded}>+ 新增</span> : null}
										{isRemoved ? <span className={styles.ruleTagRemoved}>建议移除</span> : null}
									</div>

									<button
										type="button"
										className={styles.ruleActionBtn}
										title={isRemoved ? "恢复此规则" : "移除此规则"}
										aria-label={isRemoved ? "恢复此规则" : "移除此规则"}
										onClick={() => handleToggleRemove(rule)}
									>
										{isRemoved ? <Undo2 size={11} /> : <Trash2 size={11} />}
									</button>
								</div>

								{isEditing ? (
									<div className={styles.ruleEditWrap}>
										<textarea
											className={styles.ruleEditInput}
											value={draftText}
											placeholder="输入风格规则内容…"
											onChange={(e) => setDraftText(e.target.value)}
											onBlur={() => handleCommitEdit(rule.id)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && !e.shiftKey) {
													e.preventDefault();
													handleCommitEdit(rule.id);
												} else if (e.key === "Escape") {
													setEditingId(null);
												}
											}}
											autoFocus
										/>
										<button
											type="button"
											className={styles.ghostIconBtn}
											title="确认"
											onMouseDown={(e) => {
												e.preventDefault();
												handleCommitEdit(rule.id);
											}}
										>
											<Check size={12} />
										</button>
									</div>
								) : (
									<div
										className={styles.ruleText}
										role="button"
										tabIndex={0}
										title="点击编辑规则"
										onClick={() => handleStartEdit(rule)}
										onKeyDown={(e) => {
											if (e.key === "Enter") handleStartEdit(rule);
										}}
									>
										{rule.text || "（空规则，点击输入）"}
									</div>
								)}

								{rule.reason ? <div className={styles.ruleReason}>{rule.reason}</div> : null}
							</div>
						);
					})
				)}
			</div>

			<div className={styles.rulesFooter}>
				{!preset ? (
					<input
						type="text"
						className={styles.rulesNewNameInput}
						placeholder="输入新风格名称以保存…"
						value={newName}
						onChange={(e) => setNewName(e.target.value)}
					/>
				) : null}

				<div className={styles.rulesFooterActions}>
					<button
						type="button"
						className={styles.ghostBtn}
						disabled={!dirty || evaluating}
						title="还原为当前风格的原始规则"
						onClick={onReset}
					>
						<RotateCcw size={11} />
						还原
					</button>

					<button
						type="button"
						className={styles.rulesSaveBtn}
						disabled={
							evaluating ||
							survivingCount === 0 ||
							(!preset && !newName.trim()) ||
							(Boolean(preset) && !dirty)
						}
						onClick={() => {
							onSaveToPreset(preset ? undefined : newName.trim());
							setNewName("");
						}}
					>
						<Save size={11} />
						{preset ? "保存到风格" : "存为新风格"}
					</button>
				</div>
			</div>
		</aside>
	);
}
