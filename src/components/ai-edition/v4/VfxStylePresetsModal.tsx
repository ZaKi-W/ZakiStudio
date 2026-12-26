import { Globe, Layers, Loader2, Plus, RotateCcw, Sparkles, Trash2, Undo2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
	collectVfxStyleFeedback,
	DEFAULT_VFX_STYLE_PRESETS,
	type VfxGlobalRulesConfig,
	type VfxStylePreset,
} from "@/lib/ai-edition/store/vfxStylePresets";
import { nativeBridgeClient } from "@/native";
import type { AiEditionVfxEngineId, AiEditionVfxStyleDistillResult } from "@/native/contracts";
import styles from "./VfxPackagingStage.module.css";

const GLOBAL_RULES_TAB_ID = "__global_common_rules__";

interface VfxStylePresetsModalProps {
	open: boolean;
	presets: VfxStylePreset[];
	globalRules: VfxGlobalRulesConfig;
	initialPresetId?: string | null;
	chatFeedbackMessages?: string[];
	historyFeedbackMessages?: string[];
	engine: AiEditionVfxEngineId;
	model?: string;
	onClose: () => void;
	onSavePresets: (
		next: VfxStylePreset[],
		selectId: string | null | undefined,
		nextGlobalRules: VfxGlobalRulesConfig,
	) => void;
}

export function VfxStylePresetsModal({
	open,
	presets,
	globalRules,
	initialPresetId,
	chatFeedbackMessages = [],
	historyFeedbackMessages = [],
	engine,
	model,
	onClose,
	onSavePresets,
}: VfxStylePresetsModalProps) {
	const [drafts, setDrafts] = useState<VfxStylePreset[]>(presets);
	const [globalDraft, setGlobalDraft] = useState<VfxGlobalRulesConfig>(globalRules);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [distilling, setDistilling] = useState(false);
	const [historyTargetId, setHistoryTargetId] = useState<string | null>(null);
	const draftSession = useRef(0);
	const [extractingCommon, setExtractingCommon] = useState(false);
	const [extractSummary, setExtractSummary] = useState<{
		previousGlobalPrompt: string;
		previousDrafts: VfxStylePreset[];
		extractedTitles: string[];
		summary?: string;
	} | null>(null);
	const [distillSummary, setDistillSummary] = useState<{
		presetId: string;
		previousPrompt: string;
		result: AiEditionVfxStyleDistillResult;
	} | null>(null);

	useEffect(() => {
		if (!open) return;
		setDistilling(false);
		setExtractingCommon(false);
		const cloned = presets.map((p) => ({ ...p }));
		setDrafts(cloned);
		setGlobalDraft({ ...globalRules });
		setEditingId(
			initialPresetId && cloned.some((p) => p.id === initialPresetId)
				? initialPresetId
				: (cloned[0]?.id ?? GLOBAL_RULES_TAB_ID),
		);
		setDistillSummary(null);
		setHistoryTargetId(null);
		setExtractSummary(null);
		return () => {
			// Late responses from a closed draft must never enter a new one.
			draftSession.current += 1;
		};
	}, [open, presets, globalRules, initialPresetId]);

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, onClose]);

	if (!open) return null;

	const isEditingGlobal = editingId === GLOBAL_RULES_TAB_ID;
	const current = isEditingGlobal
		? null
		: (drafts.find((p) => p.id === editingId) ?? drafts[0] ?? null);
	const activeTargetId = isEditingGlobal ? GLOBAL_RULES_TAB_ID : (current?.id ?? null);
	const includeHistory = activeTargetId !== null && historyTargetId === activeTargetId;
	const feedbackMessages = collectVfxStyleFeedback(
		chatFeedbackMessages,
		historyFeedbackMessages,
		includeHistory,
	);

	const updateCurrent = (patch: Partial<VfxStylePreset>) => {
		if (!current) return;
		setDrafts((prev) =>
			prev.map((item) => (item.id === current.id ? { ...item, ...patch } : item)),
		);
	};

	const handleAdd = () => {
		const id = `custom-${Date.now().toString(36)}`;
		const next: VfxStylePreset = {
			id,
			name: "新风格预设",
			summary: "简短描述这种风格的视觉特点",
			prompt: "",
			builtIn: false,
		};
		setDrafts((prev) => [...prev, next]);
		setEditingId(id);
	};

	const handleDelete = (id: string) => {
		const remaining = drafts.filter((p) => p.id !== id);
		setDrafts(remaining);
		if (editingId === id) {
			setEditingId(remaining[0]?.id ?? null);
		}
	};

	const handleResetDefaults = () => {
		const fresh = DEFAULT_VFX_STYLE_PRESETS.map((p) => ({ ...p }));
		setDrafts(fresh);
		setEditingId(fresh[0]?.id ?? null);
	};

	const handleConfirm = () => {
		const cleaned = drafts
			.map((p) => ({
				...p,
				name: p.name.trim() || "未命名风格",
				summary: p.summary.trim(),
				prompt: p.prompt.trim(),
			}))
			.filter((p) => p.name.length > 0);
		onSavePresets(cleaned, current?.id ?? initialPresetId ?? null, {
			enabled: globalDraft.enabled,
			prompt: globalDraft.prompt.trim(),
		});
		onClose();
	};

	const handleDistillFromChat = async () => {
		if (!activeTargetId || distilling || extractingCommon || feedbackMessages.length === 0) return;
		setDistilling(true);
		const session = draftSession.current;
		const targetId = activeTargetId;
		const targetName = isEditingGlobal ? "全局公共规则" : current?.name || "未命名风格";
		const previousPrompt = isEditingGlobal ? globalDraft.prompt : (current?.prompt ?? "");
		try {
			const res = await nativeBridgeClient.aiEdition.vfxDistillStyle({
				presetName: targetName,
				existingPrompt: previousPrompt,
				feedbackMessages,
				engine,
				model: model || undefined,
			});
			if (session !== draftSession.current) return;
			if (!res.success) {
				toast.error(res.error || "从对话提炼规则失败");
				return;
			}
			const hasChanges = res.additions.length > 0 || res.conflicts.length > 0;
			if (hasChanges && res.suggestedMergedPrompt.trim()) {
				const merged = res.suggestedMergedPrompt.trim();
				if (isEditingGlobal) {
					setGlobalDraft((prev) => ({ ...prev, prompt: merged }));
				} else {
					updateCurrent({ prompt: merged });
				}
				setDistillSummary({ presetId: targetId, previousPrompt, result: res });
				toast.success(
					`已提炼 ${res.additions.length} 条新规则${res.conflicts.length ? `、解决 ${res.conflicts.length} 处冲突` : ""}，请检查后点击保存`,
				);
			} else {
				setDistillSummary({ presetId: targetId, previousPrompt, result: res });
				toast.info("所选对话中没有新的长期偏好");
			}
		} catch (err) {
			if (session !== draftSession.current) return;
			toast.error(err instanceof Error ? err.message : "从对话提炼规则失败");
		} finally {
			if (session === draftSession.current) {
				setHistoryTargetId(null);
				setDistilling(false);
			}
		}
	};

	const handleExtractCommonRules = async () => {
		if (extractingCommon || distilling || drafts.filter((p) => p.prompt.trim()).length < 2) return;
		setExtractingCommon(true);
		const session = draftSession.current;
		const previousGlobalPrompt = globalDraft.prompt;
		const previousDrafts = drafts.map((p) => ({ ...p }));
		try {
			const res = await nativeBridgeClient.aiEdition.vfxExtractCommonRules({
				existingGlobalPrompt: globalDraft.prompt,
				presets: drafts.map((p) => ({ id: p.id, name: p.name, prompt: p.prompt })),
				engine,
				model: model || undefined,
			});
			if (session !== draftSession.current) return;
			if (!res.success) {
				toast.error(res.error || "提取公共规则失败");
				return;
			}
			if (res.extractedTitles.length > 0) {
				const updatedMap = new Map(res.updatedPresets.map((u) => [u.id, u.prompt]));
				setGlobalDraft((prev) => ({
					...prev,
					enabled: true,
					prompt: res.mergedGlobalPrompt.trim(),
				}));
				setDrafts((prev) =>
					prev.map((p) =>
						updatedMap.has(p.id) ? { ...p, prompt: updatedMap.get(p.id) ?? p.prompt } : p,
					),
				);
				setExtractSummary({
					previousGlobalPrompt,
					previousDrafts,
					extractedTitles: res.extractedTitles,
					summary: res.summary,
				});
				toast.success(`已提取 ${res.extractedTitles.length} 条共有规则并同步精简各风格预设`);
			} else {
				setExtractSummary({
					previousGlobalPrompt,
					previousDrafts,
					extractedTitles: [],
					summary: res.summary || "当前各风格预设之间未发现明显重复的共有规则",
				});
				toast.info(res.summary || "未发现可提取的重复共有规则");
			}
		} catch (err) {
			if (session !== draftSession.current) return;
			toast.error(err instanceof Error ? err.message : "提取公共规则失败");
		} finally {
			if (session === draftSession.current) setExtractingCommon(false);
		}
	};

	const activeDistillSummary =
		distillSummary && activeTargetId && distillSummary.presetId === activeTargetId
			? distillSummary
			: null;
	const distillControls = (
		<>
			{historyFeedbackMessages.length > 0 ? (
				<label
					className={styles.modalToggleLabel}
					title="仅本次提炼时，将本项目其他会话中的反馈一并发给所选模型"
				>
					<input
						type="checkbox"
						checked={includeHistory}
						disabled={distilling || extractingCommon}
						onChange={(e) => setHistoryTargetId(e.target.checked ? activeTargetId : null)}
					/>
					包含历史对话
				</label>
			) : null}
			<button
				type="button"
				className={styles.modalDistillBtn}
				disabled={distilling || extractingCommon || feedbackMessages.length === 0}
				title={
					feedbackMessages.length > 0
						? `将${includeHistory ? "本项目所选对话" : "当前对话"}中的 ${feedbackMessages.length} 条反馈发给所选模型，检查并保存后生效`
						: "当前对话暂无修改指令"
				}
				onClick={() => void handleDistillFromChat()}
			>
				{distilling ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
				<span>
					{distilling ? "正在提炼…" : includeHistory ? "从多次对话提炼" : "从当前对话提炼"}
				</span>
			</button>
		</>
	);

	return (
		<div
			className={styles.modalBackdrop}
			role="dialog"
			aria-modal="true"
			aria-label="管理风格预设提示词"
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div className={styles.modalPanel}>
				<div className={styles.modalHeader}>
					<div>
						<h3 className={styles.modalTitle}>风格预设提示词</h3>
						<p className={styles.modalSub}>本条视频的要求优先，其次是公共规则，最后是风格预设。</p>
					</div>
					<button type="button" className={styles.ghostIconBtn} aria-label="关闭" onClick={onClose}>
						<X size={15} />
					</button>
				</div>

				<div className={styles.modalBody}>
					{/* Left: Global Common Rules + Preset List */}
					<div className={styles.modalSidebar}>
						<button
							type="button"
							className={`${styles.modalListItem} ${styles.modalGlobalItem}${isEditingGlobal ? ` ${styles.modalListItemActive}` : ""}`}
							onClick={() => setEditingId(GLOBAL_RULES_TAB_ID)}
						>
							<span className={styles.modalGlobalName}>
								<Globe size={12} color="var(--accent)" />
								<span>公共规则</span>
							</span>
							<span
								className={`${styles.statusDot}${globalDraft.enabled && globalDraft.prompt.trim() ? "" : ` ${styles.statusDotIdle}`}`}
								title={
									globalDraft.enabled && globalDraft.prompt.trim()
										? "已启用（所有视频生效）"
										: "未启用或为空"
								}
							/>
						</button>

						<div className={styles.popoverDivider} />

						<div className={styles.modalList}>
							{drafts.map((item) => {
								const isSelected = item.id === current?.id;
								return (
									<div
										key={item.id}
										className={`${styles.modalListItem}${isSelected ? ` ${styles.modalListItemActive}` : ""}`}
										role="button"
										tabIndex={0}
										onClick={() => setEditingId(item.id)}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												setEditingId(item.id);
											}
										}}
									>
										<span className={styles.modalListItemName}>{item.name || "未命名风格"}</span>
										{drafts.length > 1 ? (
											<button
												type="button"
												className={styles.modalListDelete}
												title="删除此风格"
												aria-label={`删除 ${item.name}`}
												onClick={(e) => {
													e.stopPropagation();
													handleDelete(item.id);
												}}
											>
												<Trash2 size={11} />
											</button>
										) : null}
									</div>
								);
							})}
						</div>

						<button type="button" className={styles.modalAddBtn} onClick={handleAdd}>
							<Plus size={13} />
							新建风格
						</button>
					</div>

					{/* Right: Editor */}
					<div className={styles.modalEditor}>
						{isEditingGlobal ? (
							<>
								<div className={styles.modalGlobalHeader}>
									<div>
										<div className={styles.modalGlobalTitle}>全局公共规则（所有风格通用）</div>
										<div className={styles.modalGlobalSub}>
											启用后，所有视频都会沿用这里保存的偏好。
										</div>
									</div>
									<label className={styles.modalToggleLabel}>
										<input
											type="checkbox"
											checked={globalDraft.enabled}
											onChange={(e) =>
												setGlobalDraft((prev) => ({ ...prev, enabled: e.target.checked }))
											}
										/>
										<span>{globalDraft.enabled ? "已启用" : "已停用"}</span>
									</label>
								</div>

								<div className={`${styles.modalField} ${styles.modalFieldGrow}`}>
									<div className={styles.modalFieldHead}>
										<span className={styles.modalFieldLabel}>公共规则内容</span>
										<div className={styles.railHeaderActions}>
											<button
												type="button"
												className={styles.modalDistillBtn}
												disabled={
													extractingCommon ||
													distilling ||
													drafts.filter((p) => p.prompt.trim()).length < 2
												}
												title="扫描下方所有风格预设，把大家共有的重复规则提取到公共规则里，并同步精简各风格"
												onClick={() => void handleExtractCommonRules()}
											>
												{extractingCommon ? (
													<Loader2 size={11} className="animate-spin" />
												) : (
													<Layers size={11} />
												)}
												<span>{extractingCommon ? "提取中…" : "从各风格提取"}</span>
											</button>
											{distillControls}
										</div>
									</div>

									{extractSummary ? (
										<div className={styles.modalDistillSummary}>
											<div className={styles.modalDistillSummaryTop}>
												<span className={styles.modalDistillSummaryTitle}>
													{extractSummary.extractedTitles.length > 0
														? `已从各风格提取 ${extractSummary.extractedTitles.length} 条共有规则（已自动精简各风格重复项）`
														: "未发现明显重复的共有规则"}
												</span>
												{extractSummary.extractedTitles.length > 0 ? (
													<button
														type="button"
														className={styles.ghostBtn}
														onClick={() => {
															setGlobalDraft((prev) => ({
																...prev,
																prompt: extractSummary.previousGlobalPrompt,
															}));
															setDrafts(extractSummary.previousDrafts);
															setExtractSummary(null);
														}}
													>
														<Undo2 size={11} />
														撤销本次提取
													</button>
												) : null}
											</div>
											{extractSummary.extractedTitles.length > 0 ? (
												<div className={styles.modalDistillSummaryLine}>
													提取项：{extractSummary.extractedTitles.join("、")}
												</div>
											) : null}
											{extractSummary.summary ? (
												<div className={styles.modalDistillSummaryLine}>
													{extractSummary.summary}
												</div>
											) : null}
										</div>
									) : null}

									{activeDistillSummary ? (
										<div className={styles.modalDistillSummary}>
											<div className={styles.modalDistillSummaryTop}>
												<span className={styles.modalDistillSummaryTitle}>
													提炼摘要：
													{activeDistillSummary.result.additions.length === 0 &&
													activeDistillSummary.result.conflicts.length === 0
														? "未发现新的通用规则"
														: `新增 ${activeDistillSummary.result.additions.length} 条${
																activeDistillSummary.result.conflicts.length > 0
																	? ` · 覆盖冲突 ${activeDistillSummary.result.conflicts.length} 条`
																	: ""
															}`}
												</span>
												{activeDistillSummary.result.additions.length > 0 ||
												activeDistillSummary.result.conflicts.length > 0 ? (
													<button
														type="button"
														className={styles.ghostBtn}
														onClick={() => {
															setGlobalDraft((prev) => ({
																...prev,
																prompt: activeDistillSummary.previousPrompt,
															}));
															setDistillSummary(null);
														}}
													>
														<Undo2 size={11} />
														撤销本次提炼
													</button>
												) : null}
											</div>
											{activeDistillSummary.result.additions.length > 0 ? (
												<div className={styles.modalDistillSummaryLine}>
													+ 新增：
													{activeDistillSummary.result.additions.map((a) => a.title).join("、")}
												</div>
											) : null}
											{activeDistillSummary.result.conflicts.length > 0 ? (
												<div className={styles.modalDistillSummaryLineWarn}>
													⇄ 覆盖冲突：
													{activeDistillSummary.result.conflicts.map((c) => c.title).join("、")}
												</div>
											) : null}
										</div>
									) : null}

									<textarea
										className={styles.modalTextarea}
										value={globalDraft.prompt}
										readOnly={distilling || extractingCommon}
										placeholder="写下希望所有视频沿用的偏好，如素材来源、节奏和字幕规范…"
										onChange={(e) =>
											setGlobalDraft((prev) => ({ ...prev, prompt: e.target.value }))
										}
									/>
								</div>
							</>
						) : current ? (
							<>
								{globalDraft.enabled && globalDraft.prompt.trim() ? (
									<div className={styles.modalGlobalHint}>
										<Globe size={11} color="var(--accent)" />
										<span>制作时会自动叠加「公共规则」，此处只需写本风格独有的规则。</span>
									</div>
								) : null}
								<label className={styles.modalField}>
									<span className={styles.modalFieldLabel}>风格名称</span>
									<input
										type="text"
										className={styles.modalInput}
										value={current.name}
										placeholder="例如：科技教程 · 真实 UI"
										onChange={(e) => updateCurrent({ name: e.target.value })}
									/>
								</label>

								<label className={styles.modalField}>
									<span className={styles.modalFieldLabel}>一句话简介（选填）</span>
									<input
										type="text"
										className={styles.modalInput}
										value={current.summary}
										placeholder="用于在菜单里快速辨识这个风格"
										onChange={(e) => updateCurrent({ summary: e.target.value })}
									/>
								</label>

								<div className={`${styles.modalField} ${styles.modalFieldGrow}`}>
									<div className={styles.modalFieldHead}>
										<span className={styles.modalFieldLabel}>风格提示词</span>
										<div className={styles.railHeaderActions}>{distillControls}</div>
									</div>

									{activeDistillSummary ? (
										<div className={styles.modalDistillSummary}>
											<div className={styles.modalDistillSummaryTop}>
												<span className={styles.modalDistillSummaryTitle}>
													提炼摘要：
													{activeDistillSummary.result.additions.length === 0 &&
													activeDistillSummary.result.conflicts.length === 0
														? "未发现新的长期风格偏好"
														: `新增 ${activeDistillSummary.result.additions.length} 条${
																activeDistillSummary.result.conflicts.length > 0
																	? ` · 覆盖冲突 ${activeDistillSummary.result.conflicts.length} 条`
																	: ""
															}`}
												</span>
												{activeDistillSummary.result.additions.length > 0 ||
												activeDistillSummary.result.conflicts.length > 0 ? (
													<button
														type="button"
														className={styles.ghostBtn}
														onClick={() => {
															updateCurrent({ prompt: activeDistillSummary.previousPrompt });
															setDistillSummary(null);
														}}
													>
														<Undo2 size={11} />
														撤销本次提炼
													</button>
												) : null}
											</div>
											{activeDistillSummary.result.additions.length > 0 ? (
												<div className={styles.modalDistillSummaryLine}>
													+ 新增：
													{activeDistillSummary.result.additions.map((a) => a.title).join("、")}
												</div>
											) : null}
											{activeDistillSummary.result.conflicts.length > 0 ? (
												<div className={styles.modalDistillSummaryLineWarn}>
													⇄ 覆盖冲突：
													{activeDistillSummary.result.conflicts.map((c) => c.title).join("、")}
												</div>
											) : null}
										</div>
									) : null}

									<textarea
										className={styles.modalTextarea}
										value={current.prompt}
										readOnly={distilling || extractingCommon}
										placeholder="写下这种风格的画面构图、配色、字体、运镜、禁忌等要求…"
										onChange={(e) => updateCurrent({ prompt: e.target.value })}
									/>
								</div>
							</>
						) : (
							<div className={styles.modalEmpty}>点击左下角「新建风格」创建一个风格预设。</div>
						)}
					</div>
				</div>

				<div className={styles.modalFooter}>
					<button
						type="button"
						className={styles.ghostBtn}
						title={`恢复内置的 ${DEFAULT_VFX_STYLE_PRESETS.length} 套默认风格预设`}
						onClick={handleResetDefaults}
					>
						<RotateCcw size={12} />
						恢复默认预设
					</button>

					<div className={styles.modalFooterRight}>
						<button type="button" className={styles.ghostBtn} onClick={onClose}>
							取消
						</button>
						<button type="button" className={styles.modalSaveBtn} onClick={handleConfirm}>
							保存配置
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
