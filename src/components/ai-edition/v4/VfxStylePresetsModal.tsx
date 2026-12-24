import { Plus, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
	DEFAULT_VFX_STYLE_PRESETS,
	type VfxStylePreset,
} from "@/lib/ai-edition/store/vfxStylePresets";
import styles from "./VfxPackagingStage.module.css";

interface VfxStylePresetsModalProps {
	open: boolean;
	presets: VfxStylePreset[];
	initialPresetId?: string | null;
	onClose: () => void;
	onSavePresets: (next: VfxStylePreset[], selectId?: string | null) => void;
}

export function VfxStylePresetsModal({
	open,
	presets,
	initialPresetId,
	onClose,
	onSavePresets,
}: VfxStylePresetsModalProps) {
	const [drafts, setDrafts] = useState<VfxStylePreset[]>(presets);
	const [editingId, setEditingId] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		const cloned = presets.map((p) => ({ ...p }));
		setDrafts(cloned);
		setEditingId(
			initialPresetId && cloned.some((p) => p.id === initialPresetId)
				? initialPresetId
				: (cloned[0]?.id ?? null),
		);
	}, [open, presets, initialPresetId]);

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, onClose]);

	if (!open) return null;

	const current = drafts.find((p) => p.id === editingId) ?? drafts[0] ?? null;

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
		onSavePresets(cleaned, current?.id ?? null);
		onClose();
	};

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
						<p className={styles.modalSub}>
							为每种视频风格配置专属提示词；选中后可直接生成，也可在输入框补充具体要求。
						</p>
					</div>
					<button type="button" className={styles.ghostIconBtn} aria-label="关闭" onClick={onClose}>
						<X size={15} />
					</button>
				</div>

				<div className={styles.modalBody}>
					{/* Left: Preset List */}
					<div className={styles.modalSidebar}>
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
						{current ? (
							<>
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

								<label className={`${styles.modalField} ${styles.modalFieldGrow}`}>
									<span className={styles.modalFieldLabel}>风格提示词</span>
									<textarea
										className={styles.modalTextarea}
										value={current.prompt}
										placeholder="写下这种风格的画面构图、配色、字体、运镜、禁忌等要求…"
										onChange={(e) => updateCurrent({ prompt: e.target.value })}
									/>
								</label>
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
						title="恢复内置的 4 套默认风格预设"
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
