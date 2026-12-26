import { Check, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AiEditionVfxFrameAnnotation } from "@/native/contracts";
import styles from "./VfxPackagingStage.module.css";

interface VfxAnnotationOverlayProps {
	active: boolean;
	currentTime: number;
	annotations: AiEditionVfxFrameAnnotation[];
	onAddAnnotation: (ann: Omit<AiEditionVfxFrameAnnotation, "id" | "index">) => void;
	onRemoveAnnotation: (id: string) => void;
	onExitMode: () => void;
}

interface DraftShape {
	x: number;
	y: number;
	w: number;
	h: number;
	kind: "box" | "point";
}

function clamp01(v: number): number {
	return Math.max(0, Math.min(1, v));
}

export function VfxAnnotationOverlay({
	active,
	currentTime,
	annotations,
	onAddAnnotation,
	onRemoveAnnotation,
	onExitMode,
}: VfxAnnotationOverlayProps) {
	const layerRef = useRef<HTMLDivElement | null>(null);
	const isComposingRef = useRef(false);
	const lastCompositionEndAtRef = useRef(0);

	const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
	const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);
	const [draftShape, setDraftShape] = useState<DraftShape | null>(null);
	const [draftNote, setDraftNote] = useState("");

	useEffect(() => {
		if (!active) {
			setDragStart(null);
			setDragCurrent(null);
			setDraftShape(null);
			setDraftNote("");
		}
	}, [active]);

	useEffect(() => {
		if (!active) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				if (draftShape) {
					setDraftShape(null);
					setDraftNote("");
				} else {
					onExitMode();
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [active, draftShape, onExitMode]);

	const getNormPoint = (clientX: number, clientY: number) => {
		const rect = layerRef.current?.getBoundingClientRect();
		if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
		return {
			x: clamp01((clientX - rect.left) / rect.width),
			y: clamp01((clientY - rect.top) / rect.height),
		};
	};

	const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!active || e.button !== 0) return;
		// Don't start drawing when clicking inside the floating note composer or delete button
		const target = e.target as HTMLElement | null;
		if (target?.closest("[data-ann-interactive='true']")) return;
		e.preventDefault();
		e.stopPropagation();
		const pt = getNormPoint(e.clientX, e.clientY);
		setDraftShape(null);
		setDraftNote("");
		setDragStart(pt);
		setDragCurrent(pt);
		e.currentTarget.setPointerCapture(e.pointerId);
	};

	const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!dragStart) return;
		setDragCurrent(getNormPoint(e.clientX, e.clientY));
	};

	const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!dragStart) return;
		const end = getNormPoint(e.clientX, e.clientY);
		const x = Math.min(dragStart.x, end.x);
		const y = Math.min(dragStart.y, end.y);
		const w = Math.abs(end.x - dragStart.x);
		const h = Math.abs(end.y - dragStart.y);
		setDragStart(null);
		setDragCurrent(null);

		if (w < 0.015 && h < 0.015) {
			setDraftShape({ x: end.x, y: end.y, w: 0, h: 0, kind: "point" });
		} else {
			setDraftShape({ x, y, w, h, kind: "box" });
		}
		setDraftNote("");
	};

	const handleCommitDraft = () => {
		if (!draftShape) return;
		const note = draftNote.trim();
		if (!note) return;
		onAddAnnotation({
			timeSec: Number(currentTime.toFixed(2)),
			x: Number(draftShape.x.toFixed(4)),
			y: Number(draftShape.y.toFixed(4)),
			w: Number(draftShape.w.toFixed(4)),
			h: Number(draftShape.h.toFixed(4)),
			kind: draftShape.kind,
			note,
		});
		setDraftShape(null);
		setDraftNote("");
	};

	const visibleAnnotations = annotations.filter((a) => Math.abs(a.timeSec - currentTime) <= 0.65);

	const liveRect =
		dragStart && dragCurrent
			? {
					x: Math.min(dragStart.x, dragCurrent.x),
					y: Math.min(dragStart.y, dragCurrent.y),
					w: Math.abs(dragCurrent.x - dragStart.x),
					h: Math.abs(dragCurrent.y - dragStart.y),
				}
			: null;

	// Anchor floating note popover safely inside viewport bounds
	const popoverAnchor = draftShape
		? {
				leftPct: Math.min(68, Math.max(4, (draftShape.x + draftShape.w * 0.5) * 100 - 14)),
				topPct:
					draftShape.y + draftShape.h > 0.72
						? Math.max(6, draftShape.y * 100 - 18)
						: Math.min(78, (draftShape.y + draftShape.h) * 100 + 3),
			}
		: null;

	if (!active && visibleAnnotations.length === 0) return null;

	return (
		<div
			ref={layerRef}
			className={`${styles.annLayer}${active ? ` ${styles.annLayerActive}` : ""}`}
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerUp}
		>
			{active && !draftShape && !dragStart ? (
				<div className={styles.annModeHint} data-ann-interactive="true">
					<span>拖拽框选或点击打点以标注修改位置</span>
					<button
						type="button"
						className={styles.annHintClose}
						onClick={onExitMode}
						title="退出标注模式 (Esc)"
					>
						完成
					</button>
				</div>
			) : null}

			{/* Existing annotations near current frame */}
			{visibleAnnotations.map((ann) =>
				ann.kind === "point" ? (
					<div
						key={ann.id}
						className={styles.annPin}
						style={{ left: `${ann.x * 100}%`, top: `${ann.y * 100}%` }}
						title={`#${ann.index} · ${ann.note}`}
						data-ann-interactive="true"
					>
						<span>#{ann.index}</span>
						{active ? (
							<button
								type="button"
								className={styles.annBadgeDelete}
								aria-label={`删除标注 #${ann.index}`}
								onClick={() => onRemoveAnnotation(ann.id)}
							>
								<X size={9} />
							</button>
						) : null}
					</div>
				) : (
					<div
						key={ann.id}
						className={styles.annBox}
						style={{
							left: `${ann.x * 100}%`,
							top: `${ann.y * 100}%`,
							width: `${ann.w * 100}%`,
							height: `${ann.h * 100}%`,
						}}
						title={`#${ann.index} · ${ann.note}`}
					>
						<div className={styles.annBoxTag} data-ann-interactive="true">
							<span>#{ann.index}</span>
							{active ? (
								<button
									type="button"
									className={styles.annBadgeDelete}
									aria-label={`删除标注 #${ann.index}`}
									onClick={() => onRemoveAnnotation(ann.id)}
								>
									<X size={9} />
								</button>
							) : null}
						</div>
					</div>
				),
			)}

			{/* Active drag preview */}
			{liveRect && (liveRect.w >= 0.008 || liveRect.h >= 0.008) ? (
				<div
					className={styles.annBoxDraft}
					style={{
						left: `${liveRect.x * 100}%`,
						top: `${liveRect.y * 100}%`,
						width: `${liveRect.w * 100}%`,
						height: `${liveRect.h * 100}%`,
					}}
				/>
			) : null}

			{/* Committed draft shape waiting for note text */}
			{draftShape ? (
				draftShape.kind === "point" ? (
					<div
						className={styles.annPin}
						style={{ left: `${draftShape.x * 100}%`, top: `${draftShape.y * 100}%` }}
					>
						<span>#{annotations.length + 1}</span>
					</div>
				) : (
					<div
						className={styles.annBox}
						style={{
							left: `${draftShape.x * 100}%`,
							top: `${draftShape.y * 100}%`,
							width: `${draftShape.w * 100}%`,
							height: `${draftShape.h * 100}%`,
						}}
					>
						<div className={styles.annBoxTag}>#{annotations.length + 1}</div>
					</div>
				)
			) : null}

			{/* Floating inline note input */}
			{draftShape && popoverAnchor ? (
				<div
					className={styles.annPopover}
					style={{ left: `${popoverAnchor.leftPct}%`, top: `${popoverAnchor.topPct}%` }}
					data-ann-interactive="true"
				>
					<input
						type="text"
						className={styles.annPopoverInput}
						placeholder={`标注 #${annotations.length + 1}：写下这里的修改意见…`}
						value={draftNote}
						onChange={(e) => setDraftNote(e.target.value)}
						onCompositionStart={() => {
							isComposingRef.current = true;
						}}
						onCompositionEnd={() => {
							isComposingRef.current = false;
							lastCompositionEndAtRef.current = Date.now();
						}}
						onKeyDown={(e) => {
							const imeActive =
								isComposingRef.current ||
								e.nativeEvent.isComposing ||
								e.keyCode === 229 ||
								Date.now() - lastCompositionEndAtRef.current < 80;
							if (imeActive) return;
							if (e.key === "Enter") {
								e.preventDefault();
								handleCommitDraft();
							} else if (e.key === "Escape") {
								e.preventDefault();
								setDraftShape(null);
								setDraftNote("");
							}
						}}
						autoFocus
					/>
					<button
						type="button"
						className={styles.annPopoverConfirm}
						disabled={!draftNote.trim()}
						title="确认添加标注 (Enter)"
						onClick={handleCommitDraft}
					>
						<Check size={12} />
					</button>
					<button
						type="button"
						className={styles.annPopoverCancel}
						title="取消 (Esc)"
						onClick={() => {
							setDraftShape(null);
							setDraftNote("");
						}}
					>
						<X size={12} />
					</button>
				</div>
			) : null}
		</div>
	);
}
