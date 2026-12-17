import { EyeOff, Loader2, Palette, Play, RefreshCw, Scissors, X } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useScopedT } from "@/contexts/I18nContext";
import { rippleDeleteSmartMarkers } from "@/lib/ai-edition/document/timeline";
import type { AxcutDocument } from "@/lib/ai-edition/schema";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import {
	buildSmartMarkerInputs,
	dismissSmartMarker,
	projectSmartMarkers,
	transcriptFingerprint,
} from "@/lib/ai-edition/timeline/smart-markers";

import { findAssetTranscript } from "@/lib/ai-edition/transcription/status";
import { nativeBridgeClient } from "@/native/client";
import styles from "./EditorShellV4.module.css";

function useMarkers() {
	const doc = useProjectStore((s) => s.document);
	const t = useScopedT("editor");
	const timeline = doc?.timeline;
	const active = useMemo(
		() => (timeline?.smartMarkers?.length ? projectSmartMarkers(timeline) : []),
		[timeline],
	);

	function commit(next: AxcutDocument) {
		const state = useProjectStore.getState();
		if (state.document === next) return;
		state.setDocument(next);
		void state.saveDocument(next).catch(() => toast.error(t("errors.failedToSave")));
	}

	function cut(ids: string[]) {
		const current = useProjectStore.getState().document;
		if (!current) return;
		const next = rippleDeleteSmartMarkers(current, ids);
		if (next === current) return;
		commit(next);
		const newDuration = next.timeline.clips.reduce((max, c) => Math.max(max, c.timelineEndSec), 0);
		const playhead = useProjectStore.getState().currentTimeSec;
		if (playhead > newDuration) {
			useProjectStore.getState().setCurrentTime(Math.max(0, newDuration));
		}
		toast.success(t("smartMarkers.applied"));
	}
	return { doc, t, active, commit, cut };
}

export function SmartMarkerTools({
	ready,
	onOpenSettings,
}: {
	ready: boolean;
	onOpenSettings?: () => void;
}) {
	const { doc, t, active, commit, cut } = useMarkers();
	const [phase, setPhase] = useState<"preparing" | "loading" | null>(null);
	const [progress, setProgress] = useState("");
	const [completed, setCompleted] = useState("");
	const marked = Boolean(doc?.timeline.smartMarkers?.length);
	const fingerprint = useMemo(() => (doc && ready ? transcriptFingerprint(doc) : ""), [doc, ready]);
	const stale = doc?.timeline.smartMarkers?.some(
		(m) => m.transcriptFingerprint && m.transcriptFingerprint !== fingerprint,
	);

	async function analyze() {
		if (!doc || phase || !ready) return;
		setPhase("preparing");
		try {
			// Let the preparing state paint before scanning a long transcript.
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			const projectId = doc.project.id;
			const initialFingerprint = transcriptFingerprint(doc);
			const inputs = buildSmartMarkerInputs(doc);
			if (inputs.length === 0) {
				setCompleted(initialFingerprint);
				if (marked) {
					const latest = useProjectStore.getState().document;
					if (latest && latest.project.id === projectId) {
						commit({ ...latest, timeline: { ...latest.timeline, smartMarkers: [] } });
					}
				}
				toast.info(t("smartMarkers.empty"));
				return;
			}
			setPhase("loading");
			let totalMarkers = 0;
			let appliedAnyClip = false;
			for (const [i, input] of inputs.entries()) {
				const beforeClip = useProjectStore.getState().document;
				if (!beforeClip || beforeClip.project.id !== projectId) return;
				if (transcriptFingerprint(beforeClip) !== initialFingerprint) {
					toast.info(t("smartMarkers.changed"));
					return;
				}
				if (inputs.length > 1) setProgress(`${i + 1}/${inputs.length}`);
				const result = await nativeBridgeClient.aiEdition.analyzeSmartMarkers({ inputs: [input] });
				const latest = useProjectStore.getState().document;
				if (!latest || latest.project.id !== projectId) return;
				if (transcriptFingerprint(latest) !== initialFingerprint) {
					toast.info(t("smartMarkers.changed"));
					return;
				}
				// Skip if the user already removed this clip while analysis was running.
				if (!latest.timeline.clips.some((c) => c.id === input.clipId)) continue;
				// Stream-commit each clip's markers as soon as it finishes without clobbering
				// markers (or user edits) on other clips.
				const otherMarkers = latest.timeline.smartMarkers.filter((m) => m.clipId !== input.clipId);
				const nextMarkers = [...otherMarkers, ...result.markers];
				totalMarkers += result.markers.length;
				appliedAnyClip = true;
				if (
					result.markers.length > 0 ||
					otherMarkers.length !== latest.timeline.smartMarkers.length
				) {
					commit({
						...latest,
						timeline: { ...latest.timeline, smartMarkers: nextMarkers },
					});
				}
			}
			setCompleted(initialFingerprint);
			if (appliedAnyClip && totalMarkers === 0) toast.info(t("smartMarkers.empty"));
		} catch {
			toast.error(t("smartMarkers.error"), {
				action: onOpenSettings
					? { label: t("smartMarkers.settings"), onClick: onOpenSettings }
					: undefined,
			});
		} finally {
			setPhase(null);
			setProgress("");
		}
	}

	const label = t(
		!ready
			? "smartMarkers.waiting"
			: phase
				? `smartMarkers.${phase}`
				: marked
					? stale
						? "smartMarkers.stale"
						: "smartMarkers.refresh"
					: "smartMarkers.analyze",
	);
	return (
		<div className={styles.markerTools}>
			{active.length > 0 &&
				(["silence", "duplicate"] as const).map((kind) => {
					const group = active.filter((item) => item.marker.kind === kind);
					const seconds = group.reduce((sum, item) => sum + item.savings, 0);
					const action = t(
						kind === "silence" ? "smartMarkers.cutSilence" : "smartMarkers.cutDuplicate",
					);
					return (
						<div
							key={kind}
							data-kind={kind}
							className={styles.markerGroup}
							data-empty={!group.length}
						>
							<span>
								{t(`smartMarkers.${kind}`)} {group.length}
							</span>
							{group.length > 0 && (
								<button
									type="button"
									disabled={!!phase}
									aria-label={action}
									title={
										action +
										" · " +
										t("smartMarkers.savings", { count: group.length, seconds: seconds.toFixed(1) })
									}
									onClick={() => cut(group.map((item) => item.marker.id))}
								>
									<Scissors size={12} />
									<span>{action}</span>
								</button>
							)}
						</div>
					);
				})}
			<span title={label}>
				<button
					type="button"
					aria-label={label}
					disabled={!ready || !!phase}
					data-hint={ready && !phase && (marked ? stale : completed !== fingerprint)}
					onClick={analyze}
				>
					{phase ? (
						<Loader2 size={14} className="animate-spin" />
					) : marked ? (
						<RefreshCw size={14} />
					) : (
						<Palette size={14} />
					)}
					{phase ? label : !marked ? t("smartMarkers.analyze") : null} {progress}
				</button>
			</span>
			{marked && doc && (
				<button
					type="button"
					title={t("smartMarkers.clear")}
					aria-label={t("smartMarkers.clear")}
					disabled={!!phase}
					onClick={() => commit({ ...doc, timeline: { ...doc.timeline, smartMarkers: [] } })}
				>
					<X size={14} />
				</button>
			)}
		</div>
	);
}

export function SmartMarkerLayer({
	total,
	pxPerSec,
	viewport,
	seek,
}: {
	total: number;
	pxPerSec: number;
	viewport: { startSec: number; endSec: number };
	seek: (sec: number, previewEndSec?: number) => void;
}) {
	const { doc, t, active, commit, cut } = useMarkers();
	const [selected, select] = useState<string | null>(null);
	if (!doc) return null;
	return (
		<>
			{active.map(({ marker: m, span, cut: range }) => {
				if (span.end < viewport.startSec || span.start > viewport.endSec) return null;
				const duration = span.end - span.start;
				const silence = m.kind === "silence";
				const open = selected === m.id;
				const summary =
					open && !silence
						? findAssetTranscript(doc, m.assetId)
								?.segments.filter(
									(s) => s.kind === "speech" && s.startSec < m.endSec && s.endSec > m.startSec,
								)
								.map((s) => s.text)
								.join(" ")
						: "";
				const label = t(`smartMarkers.${m.kind}`);
				return (
					<Popover
						key={m.id}
						open={open}
						onOpenChange={(value) => {
							select(value ? m.id : null);
							if (value) {
								seek(Math.max(0, span.start - 0.3));
							}
						}}
					>
						<PopoverTrigger asChild>
							<button
								type="button"
								className={styles.marker}
								data-kind={m.kind}
								aria-label={label + " " + span.start.toFixed(2) + "s"}
								onPointerDown={(event) => event.stopPropagation()}
								style={{
									left: (span.start / total) * 100 + "%",
									width: (duration / total) * 100 + "%",
								}}
							>
								<span
									style={{
										left: ((range.start - span.start) / duration) * 100 + "%",
										right: ((span.end - range.end) / duration) * 100 + "%",
									}}
								/>
								{duration * pxPerSec >= 44 && <b>{label}</b>}
							</button>
						</PopoverTrigger>
						<PopoverContent
							side="top"
							sideOffset={8}
							collisionPadding={10}
							data-kind={m.kind}
							className={styles.markerCard}
							onPointerDown={(event) => event.stopPropagation()}
							onCloseAutoFocus={(event) => event.preventDefault()}
						>
							<header>
								<strong>{t(silence ? "smartMarkers.longSilence" : "smartMarkers.retake")}</strong>
								<code>
									{duration.toFixed(2)}s
									{silence &&
										" → " +
											t("smartMarkers.cutDuration", {
												seconds: (range.end - range.start).toFixed(2),
											})}
								</code>
								<button
									type="button"
									aria-label={t("smartMarkers.close")}
									onClick={() => select(null)}
								>
									<X size={14} />
								</button>
							</header>
							{m.reason && <p>{m.reason}</p>}
							{silence ? (
								<small>
									{t("smartMarkers.padding", {
										before: (range.start - span.start).toFixed(2),
										after: (span.end - range.end).toFixed(2),
									})}
								</small>
							) : (
								<>
									{summary && <p>{summary}</p>}
									{m.matchedText && (
										<small>{t("smartMarkers.retained", { text: m.matchedText })}</small>
									)}
								</>
							)}
							<footer>
								<button
									type="button"
									onClick={() => {
										select(null);
										cut([m.id]);
									}}
								>
									<Scissors size={13} />
									{t("smartMarkers.cut")}
								</button>
								<button
									type="button"
									onClick={() => {
										select(null);
										commit(dismissSmartMarker(doc, m.id));
									}}
								>
									<EyeOff size={13} />
									{t("smartMarkers.dismiss")}
								</button>
								<button
									type="button"
									aria-label={t("smartMarkers.preview")}
									title={t("smartMarkers.preview")}
									onClick={() => {
										seek(Math.max(0, span.start - 0.5), Math.min(total, span.end + 0.5));
									}}
								>
									<Play size={14} />
								</button>
							</footer>
						</PopoverContent>
					</Popover>
				);
			})}
		</>
	);
}
