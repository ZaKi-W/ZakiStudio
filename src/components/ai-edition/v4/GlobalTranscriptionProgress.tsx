import {
	AlertCircle,
	Check,
	ChevronDown,
	Languages,
	Loader2,
	Palette,
	Settings2,
	Sparkles,
	X,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useScopedT } from "@/contexts/I18nContext";
import { TRANSLATION_LANGUAGES } from "@/lib/ai-edition/captions/languages";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import {
	POST_TRANSCRIPTION_ACTION_ORDER,
	type PostTranscriptionActionId,
	useGlobalTranscriptionProgress,
	useTranscriptionStore,
} from "@/lib/ai-edition/store/transcriptionStore";
import styles from "./EditorShellV4.module.css";

interface GlobalTranscriptionProgressProps {
	onOpenProviderSettings: () => void;
}

const ACTION_ICONS: Record<PostTranscriptionActionId, ReactNode> = {
	proofread: <Sparkles size={13} aria-hidden />,
	bilingual: <Languages size={13} aria-hidden />,
	smartMarkers: <Palette size={13} aria-hidden />,
};

const AUTO_DISMISS_MS = 5000;

export function GlobalTranscriptionProgress({
	onOpenProviderSettings,
}: GlobalTranscriptionProgressProps) {
	const t = useScopedT("editor");
	const summary = useGlobalTranscriptionProgress();
	const togglePostAction = useTranscriptionStore((s) => s.togglePostAction);
	const setBilingualTarget = useTranscriptionStore((s) => s.setBilingualTarget);
	const dismissPipelineResult = useTranscriptionStore((s) => s.dismissPipelineResult);
	const llmConfig = useLlmStore((s) => s.snapshot?.config ?? null);

	const [open, setOpen] = useState(false);

	useEffect(() => {
		if (!summary.visible) setOpen(false);
	}, [summary.visible]);

	// Auto-dismiss the "done" badge after a short beat unless the user is
	// actively inspecting the popover. Errors stay until dismissed.
	useEffect(() => {
		if (summary.isTranscribing || summary.pipeline.status !== "done" || open) return;
		const timer = window.setTimeout(() => {
			dismissPipelineResult();
		}, AUTO_DISMISS_MS);
		return () => window.clearTimeout(timer);
	}, [summary.isTranscribing, summary.pipeline.status, open, dismissPipelineResult]);

	if (!summary.visible) return null;

	const { percent, phase, totalJobs, completedJobs, armedActionCount, postActions, pipeline } =
		summary;

	const isTranscribing = summary.isTranscribing && pipeline.status !== "running";
	const activeIndex = pipeline.activeStep
		? POST_TRANSCRIPTION_ACTION_ORDER.indexOf(pipeline.activeStep)
		: -1;
	const phaseLabel =
		phase === "extracting-audio"
			? t("topbar.transcriptionPhaseExtracting")
			: phase === "loading-model"
				? t("topbar.transcriptionPhaseLoadingModel")
				: t("topbar.transcriptionPhaseTranscribing");

	const activeStepLabel = pipeline.activeStep
		? t(`topbar.postAction.${pipeline.activeStep}`)
		: null;

	const triggerStatusText = isTranscribing
		? `${t("topbar.transcribingShort")} ${percent}%`
		: pipeline.status === "running"
			? pipeline.stepProgress !== null
				? `${activeStepLabel ?? t("topbar.postActionRunning")} ${pipeline.stepProgress}%`
				: `${activeStepLabel ?? t("topbar.postActionRunning")}…`
			: pipeline.status === "error"
				? t("topbar.transcriptionPipelineError")
				: t("topbar.transcriptionPipelineDoneShort");

	const showProgressFill =
		isTranscribing || (pipeline.status === "running" && pipeline.stepProgress !== null);
	const barPercent = isTranscribing ? percent : (pipeline.stepProgress ?? 0);

	const hasAiConfig = Boolean(llmConfig);
	const isRunning = isTranscribing || pipeline.status === "running";
	const isError = !isRunning && pipeline.status === "error";
	const isDone = !isRunning && pipeline.status === "done";

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					className={`${styles.transcriptionPillBtn}${
						isError ? ` ${styles.transcriptionPillError}` : ""
					}${isDone ? ` ${styles.transcriptionPillDone}` : ""}`}
					aria-label={t("topbar.transcriptionProgressAria", { status: triggerStatusText })}
					title={t("topbar.transcriptionClickToQueue")}
					data-testid="global-transcription-progress"
				>
					{isRunning ? (
						<Loader2 size={12} className={`animate-spin ${styles.transcriptionPillSpinner}`} />
					) : isError ? (
						<AlertCircle size={12} className={styles.transcriptionPillErrorIcon} />
					) : (
						<Check size={12} className={styles.transcriptionPillDoneIcon} />
					)}
					<span className={styles.transcriptionPillText}>{triggerStatusText}</span>
					{hasAiConfig && armedActionCount > 0 && isRunning ? (
						<span
							className={styles.transcriptionArmedBadge}
							data-testid="transcription-armed-count"
						>
							+{armedActionCount}
						</span>
					) : null}
					<ChevronDown size={11} aria-hidden className={styles.modelSwitcherChevron} />
					{showProgressFill ? (
						<span className={styles.transcriptionPillTrack} aria-hidden>
							<span className={styles.transcriptionPillFill} style={{ width: `${barPercent}%` }} />
						</span>
					) : null}
				</button>
			</PopoverTrigger>

			<PopoverContent
				align="end"
				sideOffset={6}
				className={styles.transcriptionPopover}
				data-testid="global-transcription-popover"
			>
				<div className={styles.transcriptionPopoverHeader}>
					<div className={styles.transcriptionPopoverTitleRow}>
						<span className={styles.transcriptionPopoverTitle}>
							{isTranscribing
								? phaseLabel
								: pipeline.status === "running"
									? t("topbar.transcriptionRunningStep", {
											step: activeStepLabel ?? "",
										})
									: pipeline.status === "error"
										? t("topbar.transcriptionPipelineError")
										: t("topbar.transcriptionPipelineDoneShort")}
						</span>
						<span className={styles.transcriptionPopoverPct} data-testid="transcription-percent">
							{isTranscribing
								? `${percent}%`
								: pipeline.status === "running" && pipeline.stepProgress !== null
									? `${pipeline.stepProgress}%`
									: isDone
										? "100%"
										: ""}
						</span>
					</div>
					{isTranscribing && totalJobs > 1 ? (
						<div className={styles.transcriptionPopoverSub}>
							{t("topbar.transcriptionClipCount", {
								current: Math.min(completedJobs + 1, totalJobs),
								total: totalJobs,
							})}
						</div>
					) : null}
					{showProgressFill ? (
						<div
							className={styles.transcriptionBarTrack}
							role="progressbar"
							aria-valuemin={0}
							aria-valuemax={100}
							aria-valuenow={barPercent}
						>
							<div className={styles.transcriptionBarFill} style={{ width: `${barPercent}%` }} />
						</div>
					) : null}
				</div>

				<div className={styles.transcriptionActionsSection}>
					<div className={styles.transcriptionSectionHead}>
						{t("topbar.afterTranscriptionTitle")}
					</div>

					<div className={styles.transcriptionActionList}>
						{POST_TRANSCRIPTION_ACTION_ORDER.map((actionId, index) => {
							const checked = hasAiConfig && postActions[actionId];
							const stepState = pipeline.steps[actionId];
							const stepRunning = stepState?.status === "running";
							const stepDone = stepState?.status === "done";
							const stepFailed = stepState?.status === "failed";
							const locked = !hasAiConfig || !isRunning || index <= activeIndex;

							return (
								<div key={actionId} className={styles.transcriptionActionWrap}>
									<button
										type="button"
										role="checkbox"
										aria-checked={checked || stepDone}
										disabled={locked}
										data-testid={`post-action-${actionId}`}
										className={`${styles.transcriptionActionItem}${
											checked || stepRunning ? ` ${styles.transcriptionActionItemActive}` : ""
										}${stepFailed ? ` ${styles.transcriptionActionItemError}` : ""}`}
										onClick={() => togglePostAction(actionId)}
									>
										<span
											className={`${styles.transcriptionActionCheck}${
												checked || stepDone ? ` ${styles.transcriptionActionCheckOn}` : ""
											}`}
											aria-hidden
										>
											{stepRunning ? (
												<Loader2 size={10} className="animate-spin" />
											) : stepFailed ? (
												<AlertCircle size={10} />
											) : checked || stepDone ? (
												<Check size={10} />
											) : null}
										</span>
										<span className={styles.transcriptionActionIcon}>{ACTION_ICONS[actionId]}</span>
										<span className={styles.transcriptionActionCopy}>
											<span className={styles.transcriptionActionLabel}>
												{index + 1}. {t(`topbar.postAction.${actionId}`)}
											</span>
											<span className={styles.transcriptionActionDesc}>
												{stepFailed && stepState?.error
													? stepState.error
													: stepDone
														? t("topbar.postActionStatusDone")
														: stepRunning
															? t("topbar.postActionStatusRunning")
															: t(`topbar.postActionDesc.${actionId}`)}
											</span>
										</span>
									</button>

									{actionId === "bilingual" && checked && !locked ? (
										<div className={styles.transcriptionLangRow}>
											<label
												htmlFor="global-bilingual-target"
												className={styles.transcriptionLangLabel}
											>
												{t("topbar.bilingualTargetLabel")}
											</label>
											<select
												id="global-bilingual-target"
												data-testid="bilingual-target-select"
												className={styles.transcriptionLangSelect}
												value={postActions.bilingualTarget}
												onChange={(e) => setBilingualTarget(e.target.value)}
											>
												{TRANSLATION_LANGUAGES.map((lang) => (
													<option key={lang.code} value={lang.code}>
														{lang.label}
													</option>
												))}
											</select>
										</div>
									) : null}
								</div>
							);
						})}
					</div>
				</div>

				{!hasAiConfig ? (
					<div className={styles.transcriptionPopoverFooter}>
						<button
							type="button"
							className={styles.modelManageBtn}
							onClick={() => {
								setOpen(false);
								onOpenProviderSettings();
							}}
						>
							<Settings2 size={12} aria-hidden />
							<span>{t("topbar.transcriptionNeedAiProvider")}</span>
						</button>
					</div>
				) : !isRunning ? (
					<div className={styles.transcriptionPopoverFooter}>
						<button
							type="button"
							className={styles.modelManageBtn}
							onClick={() => {
								setOpen(false);
								dismissPipelineResult();
							}}
						>
							<X size={12} aria-hidden />
							<span>{t("topbar.transcriptionDismiss")}</span>
						</button>
					</div>
				) : null}
			</PopoverContent>
		</Popover>
	);
}
