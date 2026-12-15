// Export dialog for the new editor. Wires together:
// 1. pickExportSavePath (native save dialog)
// 2. the native D3D exporter (exportMultiNative / exportGifNative)
// 3. writeExportToPath (writes the resulting buffer to disk)
//
// Format/quality/GIF options live in the dialog's local state. The
// legacy `ExportDialog` (in components/video-editor) is the rich version
// used by the legacy VideoEditor; this one is a compact surface tuned for
// the new shell's modal style.

import { Download, FileVideo, FolderOpen, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { useScopedT } from "@/contexts/I18nContext";
import {
	collectEffectiveClipDims,
	type Dims,
	pickExtremeDims,
	resolveAspectRatioValue,
} from "@/lib/ai-edition/document/outputFormat";
import { performanceBaseline } from "@/lib/ai-edition/perf/performanceBaseline";
import { portraitSource } from "@/lib/ai-edition/portrait/source";
import type { AxcutDocument } from "@/lib/ai-edition/schema";
import { getEditorSettings } from "@/lib/ai-edition/store/editorSettings";
import { resolveClipSourceEndSec } from "@/lib/ai-edition/timeline/clipDuration";
import { calculateSpeedAdjustedDurationSec } from "@/lib/ai-edition/timeline/speed";
import {
	calculatePresetMp4ExportSettings,
	type ExportCompressionPreset,
	type ExportFormat,
	type ExportProgress,
	type ExportResolution,
	type ExportVideoCodec,
	GIF_FRAME_RATES,
	GIF_SIZE_PRESETS,
	type GifFrameRate,
	type GifSizePreset,
} from "@/lib/exporter";
import { calculateMp4ExportSettings, wouldUpscale } from "@/lib/exporter/mp4ExportSettings";
import { loadUserPreferences, saveUserPreferences } from "@/lib/userPreferences";
import {
	cancelExportNative,
	exportGifNative,
	exportMultiNative,
	useIsCpuCompositor,
} from "@/native";
import type { CompositorClipInput } from "@/native/contracts";
import { buildSceneDescription, resolveVisibleClips } from "@/native/sceneDescription";
import { ModalShell } from "./Modals";
import styles from "./NewEditorShell.module.css";

type Phase = "idle" | "configuring" | "rendering" | "writing" | "done" | "error";

/**
 * Sanitize a project title for use as a default export filename.
 * Preserves Unicode letters/digits (e.g. Chinese/Japanese/Korean) while
 * stripping characters forbidden by macOS/Windows filesystems.
 */
export function sanitizeExportFileName(
	title: string | null | undefined,
	format: ExportFormat,
): string {
	const withoutControlChars = [...(title || "ZakiStudio")]
		.map((ch) => (ch.charCodeAt(0) < 32 ? "_" : ch))
		.join("");
	const cleaned = withoutControlChars
		.replace(/[\\/:*?"<>|]+/g, "_")
		.replace(/\s+/g, " ")
		.replace(/^[.\s_]+|[.\s_]+$/g, "")
		.slice(0, 60)
		.trim();
	const ext = format === "gif" ? ".gif" : ".mp4";
	return `${cleaned || "export"}${ext}`;
}

/** Human-readable elapsed wall time for the export completion summary. */
export function formatElapsedDuration(totalSeconds: number): string {
	const safe = Math.max(0, totalSeconds);
	if (safe < 60) {
		return `${safe.toFixed(1)}s`;
	}
	const whole = Math.round(safe);
	const h = Math.floor(whole / 3600);
	const m = Math.floor((whole % 3600) / 60);
	const s = whole % 60;
	if (h > 0) {
		return `${h}h ${m}m ${s}s`;
	}
	return `${m}m ${s}s`;
}

/** hh:mm:ss (always shows hours, unlike the shared mm:ss `formatTimePadded`) — exports can run
 *  past an hour on either axis (video duration or render wall-time). */
function formatHms(totalSeconds: number): string {
	const s = Math.max(0, Math.round(totalSeconds));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	return [h, m, sec].map((v) => v.toString().padStart(2, "0")).join(":");
}

/** Maps the document's timeline to the native multiclip export contract: ordered,
 *  trim-narrowed clips (`resolveVisibleClips` — shared with `buildSceneDescription` and
 *  `NativeCompositorOverlay`, so export/preview/scene all see the exact same clip stream),
 *  each with its asset's screen file + camera file (falls back to the screen when a clip has
 *  no camera — the no-webcam layout is a later step) and its source trim. */
function buildNativeClipList(document: AxcutDocument): CompositorClipInput[] {
	const assetById = new Map(document.assets.map((a) => [a.id, a]));
	const cameraOnly = getEditorSettings(document).recordingMode === "camera-only";
	return resolveVisibleClips(document).flatMap((clip) => {
		const asset = assetById.get(clip.assetId);
		if (!asset?.originalPath) {
			return [];
		}
		const cam = asset.cameraTrack;
		const mattePath = portraitSource(asset, cameraOnly)?.mattePath;
		// sourceEndSec is optional in the schema (unknown until probed) — fall back through
		// the single canonical precedence used by every consumer (clip.probe → asset.duration
		// → timeline-length guess). See `resolveClipSourceEndSec` for the full order.
		const sourceEndSec = resolveClipSourceEndSec(clip, asset);
		// ponytail: matches the rule in `buildSceneDescription` — screen recordings
		// from this app always carry a decodable audio track (the webcam path
		// never does), so the only clips that reach this branch already have audio.
		// If a per-asset audio-probe flag lands on the schema later, swap to
		// `Boolean(asset.audio)` here too and keep these two derivation paths in
		// lock-step with `buildSceneDescription` in src/native/sceneDescription.ts.
		return [
			{
				screenPath: asset.originalPath,
				webcamPath: cam?.sourcePath ?? asset.originalPath,
				...(mattePath ? { mattePath } : {}),
				sourceStartSec: clip.sourceStartSec,
				sourceEndSec,
				webcamOffsetSec: cam ? (cam.startMs + cam.offsetMs) / 1000 : 0,
				hasAudio: true,
			},
		];
	});
}

const RESOLUTION_OPTIONS: Array<{
	value: ExportResolution;
	label?: string;
	labelKey?: string;
}> = [
	{ value: "720p", label: "720p" },
	{ value: "1080p", label: "1080p" },
	{ value: "1440p", label: "2K" },
	{ value: "4k", label: "4K" },
	{ value: "source", labelKey: "exportDialog.resolutionOriginal" },
];

function formatBitrateMbps(bitrate: number): string {
	const mbps = bitrate / 1_000_000;
	return `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

const COMPRESSION_OPTIONS: Array<{ value: ExportCompressionPreset; labelKey: string }> = [
	{ value: "studio", labelKey: "exportDialog.compressionStudio" },
	{ value: "social", labelKey: "exportDialog.compressionSocialMedia" },
	{ value: "web", labelKey: "exportDialog.compressionWeb" },
	{ value: "web-low", labelKey: "exportDialog.compressionWebLow" },
];

interface ExportDialogProps {
	open: boolean;
	onClose: () => void;
	document: AxcutDocument | null;
}

export function ExportDialog({ open, onClose, document }: ExportDialogProps) {
	const t = useScopedT("editor");
	const ts = useScopedT("settings");
	// No usable GPU: the export still applies every effect (output is identical), it
	// just runs on the software encoder and takes minutes instead of seconds.
	const cpuCompositor = useIsCpuCompositor();
	const [initialPreferences] = useState(() => loadUserPreferences());
	const [format, setFormat] = useState<ExportFormat>(initialPreferences.exportFormat);
	const [resolution, setResolution] = useState<ExportResolution>(
		initialPreferences.exportResolution,
	);
	const [compression, setCompression] = useState<ExportCompressionPreset>(
		initialPreferences.exportCompression,
	);
	const [fps, setFps] = useState<24 | 30 | 60>(initialPreferences.exportFrameRate);
	const [codec, setCodec] = useState<ExportVideoCodec>(initialPreferences.exportCodec);
	const [gifFrameRate, setGifFrameRate] = useState<GifFrameRate>(
		initialPreferences.exportGifFrameRate,
	);
	const [gifSize, setGifSize] = useState<GifSizePreset>(initialPreferences.exportGifSize);
	const [gifLoop, setGifLoop] = useState<boolean>(initialPreferences.exportGifLoop);
	const [phase, setPhase] = useState<Phase>("idle");
	const [progress, setProgress] = useState<ExportProgress | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [savedPath, setSavedPath] = useState<string | null>(null);
	const [elapsedSec, setElapsedSec] = useState<number | null>(null);
	const [cancelling, setCancelling] = useState(false);

	// (Old behavior: the native compositor overlay used to be a top-level OS window outside the
	//  Chromium surface, so we'd hide it here to put this modal in front. The compositor now
	//  streams into a normal `<canvas>` inside the DOM — CSS z-index handles stacking naturally
	//  and there's no OS window to hide. The hide/show dance is now dead code; removed.)

	// Source dimensions come straight off `asset.video`. This dialog used to probe missing ones
	// into local state as a fallback for recordings that were never probed; `useTimeline` now
	// backfills them on editor load (before this dialog can open) and persists them, so every
	// consumer reads the one populated source instead of each re-probing on its own.
	const primaryAsset = useMemo(
		() =>
			document
				? (document.assets.find((a) => a.id === document.project.primaryAssetId) ??
					document.assets[0])
				: null,
		[document],
	);

	// Per-clip EFFECTIVE (post-crop) dims — single source of truth for both the "largest"
	// and "smallest" picks below, computed once instead of two near-identical hand-rolled
	// reduce+fallback loops. Crop is per-clip, so this must iterate clips, not assets: the
	// same recording can be cropped differently in two different clips on the timeline.
	const effectiveClipDims = useMemo<Dims[]>(
		() => (document ? collectEffectiveClipDims(document) : []),
		[document],
	);
	// (The "largest clip" pick lived here for the old renderer-side GIF path, which
	// sized to the best available footage independently of the quality tier. GIF now
	// goes through the same native exporter as MP4 and shares its sizing, so only the
	// smallest-clip pick below is still needed.)

	// Smallest clip's true (cropped) footprint on the timeline. It drives the
	// honest upscale warning for fixed 720p/1080p/4K tiers and preserves the old
	// source-sized meaning of GIF's "Original" option.
	const smallestSource = useMemo(
		() => pickExtremeDims(effectiveClipDims, "smallest"),
		[effectiveClipDims],
	);

	// Aspect the export normalizes to: the timeline's selected ratio (mirrors documentExporter),
	// so the sizes shown match what the export produces. Read through `getEditorSettings` — the
	// same typed façade the ratio dropdown writes through and `buildSceneDescription` reads — so
	// this dialog can't drift from the compositor if the storage ever moves. `resolveAspectRatioValue`
	// owns the legacy "native" case (uncropped reference asset), previously hand-rolled here.
	const EXPORT_ASPECT = useMemo(
		() => resolveAspectRatioValue(document, getEditorSettings(document).aspectRatio),
		[document],
	);
	// Output dimensions follow the selected project aspect ratio; a 4:3 "4K"
	// export is 2880x2160, matching Screen Studio's short-side tier model.
	// GIF is 8-bit indexed and grows fast with area, so the size preset caps the
	// output height rather than following the quality tier. `original` keeps the
	// tier's dims; the native side falls back to its own defaults when undefined.
	const gifOutputDims = (
		preset: GifSizePreset,
		tierDims: { width: number; height: number } | null,
	): { width?: number; height?: number } => {
		if (!tierDims) return {};
		const maxHeight = GIF_SIZE_PRESETS[preset].maxHeight;
		if (!Number.isFinite(maxHeight) || tierDims.height <= maxHeight) {
			return { width: tierDims.width, height: tierDims.height };
		}
		const scale = maxHeight / tierDims.height;
		// Even dimensions: the compositor rasterises to this size and the readback
		// assumes a tightly-packed RGBA buffer.
		const even = (n: number) => Math.max(2, Math.round(n * scale) & ~1);
		return { width: even(tierDims.width), height: even(tierDims.height) };
	};

	const tierOutputDims = (
		value: ExportResolution = resolution,
		compressionOverride: ExportCompressionPreset = compression,
	) =>
		calculatePresetMp4ExportSettings({
			resolution: value,
			compression: compressionOverride,
			fps,
			aspectRatioValue: EXPORT_ASPECT,
			sourceWidth: smallestSource?.width,
			sourceHeight: smallestSource?.height,
		});
	const selectedMp4Settings = tierOutputDims();
	const gifSourceDims = useMemo(
		() =>
			smallestSource
				? calculateMp4ExportSettings({
						quality: "source",
						sourceWidth: smallestSource.width,
						sourceHeight: smallestSource.height,
						aspectRatioValue: EXPORT_ASPECT,
					})
				: null,
		[smallestSource, EXPORT_ASPECT],
	);
	const resolvedGifDims = gifOutputDims(gifSize, gifSourceDims);
	const estimatedDurationSec = useMemo(() => {
		if (!document) return 0;
		const clips = buildNativeClipList(document);
		const scene = buildSceneDescription(document);
		return calculateSpeedAdjustedDurationSec(clips, scene.speedRegions);
	}, [document]);
	const estimatedMaxOutputSizeMb =
		estimatedDurationSec > 0
			? Math.ceil(((selectedMp4Settings.bitrate + 192_000) * estimatedDurationSec) / 8_000_000)
			: null;

	useEffect(() => {
		if (!open) {
			setPhase("idle");
			setProgress(null);
			setError(null);
			setSavedPath(null);
			setCancelling(false);
		}
	}, [open]);

	const handleClose = () => {
		if (phase === "rendering" || phase === "writing") return;
		onClose();
	};

	const handleCancelOrClose = () => {
		if (phase === "rendering") {
			if (cancelling) return;
			setCancelling(true);
			void cancelExportNative().catch((err) => {
				console.warn("[export] failed to request export cancellation:", err);
			});
			return;
		}
		handleClose();
	};

	const handleStart = async () => {
		if (!document) return;
		const asset = primaryAsset;
		if (!asset) {
			setError(t("exportDialog.addVideoBeforeExporting"));
			setPhase("error");
			return;
		}

		const suggested = sanitizeExportFileName(document.project.title, format);

		setPhase("configuring");
		setError(null);
		setProgress(null);
		setSavedPath(null);
		setElapsedSec(null);
		setCancelling(false);

		let pickedPath: string | undefined;
		try {
			const picker = await window.electronAPI?.pickExportSavePath?.(suggested);
			pickedPath = picker && "path" in picker ? picker.path : undefined;
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			setPhase("error");
			return;
		}
		if (!pickedPath) {
			setPhase("idle");
			return;
		}

		// Both formats go through the native D3D exporter — same clips, same scene,
		// same frame walk in the compositor crate; only the container differs. There
		// is no CPU/web fallback: that path silently regressed to an ultra-slow CPU
		// render once, which is exactly the failure mode a flag-gated fallback
		// invites. Background/layout/webcam/cursor/effects come from the same scene
		// as the live preview, so an export can no longer disagree with what the
		// user previewed.
		{
			setPhase("rendering");
			// Render the real timeline when there are clips; else fall back to the fixture.
			const clips = buildNativeClipList(document);
			const scene = buildSceneDescription(document);
			// GIF runs at its own frame rate, so the progress total has to use it.
			const outFps = format === "gif" ? gifFrameRate : fps;
			// Total frames the encoder will produce, adjusted for speed regions so the
			// progress percentage and ETA stay accurate when clips are sped up or slowed down.
			const totalDurationSec = calculateSpeedAdjustedDurationSec(clips, scene.speedRegions);
			const totalFrames = Math.max(1, Math.round(totalDurationSec * outFps));
			const startedAt = Date.now();
			const unsubscribeProgress = window.electronAPI?.onNativeExportProgress?.((frames) => {
				const elapsedS = (Date.now() - startedAt) / 1000;
				const fractionDone = Math.min(1, frames / totalFrames);
				const estimatedTimeRemaining = fractionDone > 0 ? elapsedS / fractionDone - elapsedS : 0;
				setProgress({
					currentFrame: frames,
					totalFrames,
					percentage: fractionDone * 100,
					estimatedTimeRemaining,
				});
			});
			let finishFailure: (() => void) | null = null;
			let finishCancellation: (() => void) | null = null;
			try {
				const sceneJson = JSON.stringify(scene);
				const outDims = tierOutputDims();
				if (clips.length === 0) {
					throw new Error(t("exportDialog.nothingToExport"));
				}
				const finishSuccess = performanceBaseline.measure("nativeExport.successMs");
				finishFailure = performanceBaseline.measure("nativeExport.failureMs");
				finishCancellation = performanceBaseline.measure("nativeExport.cancelledMs");
				const stats =
					format === "gif"
						? await exportGifNative(clips, pickedPath, sceneJson, {
								// GIF is 256-colour and grows fast; cap the long edge at the
								// chosen preset rather than exporting at source size.
								...resolvedGifDims,
								fps: gifFrameRate,
								// 0 = infinite, the historical GIF default; 1 = play once.
								loopCount: gifLoop ? 0 : 1,
							})
						: await exportMultiNative(clips, pickedPath, sceneJson, {
								width: outDims.width,
								height: outDims.height,
								fps,
								bitrate: outDims.bitrate,
								codec,
							});
				finishSuccess();
				// UI work below is outside the native operation and must not be
				// misclassified as a failed export after a successful native return.
				finishFailure = null;
				finishCancellation = null;
				setSavedPath(pickedPath);
				const wallSec =
					Number.isFinite(stats.wallS) && stats.wallS >= 0
						? stats.wallS
						: (Date.now() - startedAt) / 1000;
				setElapsedSec(wallSec);
				setPhase("done");
				toast.success(t("exportDialog.exportedVideo"), {
					description: `${pickedPath} · ${formatHms(stats.videoDurationS)} ${t("exportDialog.exportedVideoOf")} ${formatHms(stats.wallS)}`,
					action: {
						label: t("exportDialog.showInFolder"),
						onClick: () => {
							// `revealInFolder` is a bare ipcRenderer.invoke, so it rejects when
							// the main handler throws. The export already succeeded — failing to
							// open the folder is not worth a second toast, but it is worth a line.
							void window.electronAPI?.revealInFolder?.(pickedPath).catch((err) => {
								console.warn("[export] failed to reveal the file in its folder:", err);
							});
						},
					},
				});
			} catch (err) {
				const errMsg = err instanceof Error ? err.message : String(err);
				const isCancelled =
					(err instanceof Error && err.name === "AbortError") ||
					errMsg.includes("EXPORT_CANCELLED");
				if (isCancelled) {
					finishCancellation?.();
					setCancelling(false);
					setPhase("idle");
					setProgress(null);
					setError(null);
					toast.info(t("exportDialog.exportCancelled"));
				} else {
					finishFailure?.();
					setCancelling(false);
					setError(errMsg);
					setPhase("error");
					toast.error(t("exportDialog.exportFailed"), {
						description: errMsg,
					});
				}
			} finally {
				unsubscribeProgress?.();
			}
			return;
		}
	};

	const isBusy = phase === "rendering" || phase === "writing" || phase === "configuring";
	const pct = progress?.percentage ?? 0;
	const gifSizeLabel = GIF_SIZE_PRESETS[gifSize].label;

	return (
		<ModalShell
			open={open}
			onClose={handleClose}
			title={t("exportDialog.title")}
			subtitle={t("exportDialog.subtitle")}
		>
			<div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
				<div
					style={{
						display: "grid",
						gridTemplateColumns: "1fr 1fr",
						gap: 8,
					}}
				>
					<FormatToggle
						active={format === "mp4"}
						label={ts("exportFormat.mp4")}
						icon={<FileVideo size={18} />}
						onClick={() => {
							setFormat("mp4");
							saveUserPreferences({ exportFormat: "mp4" });
						}}
						disabled={isBusy}
					/>
					<FormatToggle
						active={format === "gif"}
						label={ts("exportFormat.gif")}
						icon={<Download size={18} />}
						onClick={() => {
							setFormat("gif");
							saveUserPreferences({ exportFormat: "gif" });
						}}
						disabled={isBusy}
					/>
				</div>

				{format === "mp4" ? (
					<section>
						<div
							style={{
								font: "500 11px/1 var(--font-body)",
								textTransform: "uppercase",
								letterSpacing: "0.06em",
								color: "var(--muted)",
								marginBottom: 8,
							}}
						>
							{t("exportDialog.size")}
						</div>
						<div
							style={{
								display: "grid",
								gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
								gap: 6,
							}}
						>
							{RESOLUTION_OPTIONS.map((option) => (
								<button
									type="button"
									key={option.value}
									disabled={isBusy}
									onClick={() => {
										setResolution(option.value);
										saveUserPreferences({ exportResolution: option.value });
									}}
									style={{
										display: "flex",
										flexDirection: "column",
										alignItems: "center",
										textAlign: "center",
										gap: 2,
										padding: "10px 6px",
										border: `1px solid ${resolution === option.value ? "var(--accent)" : "var(--border)"}`,
										borderRadius: 10,
										background:
											resolution === option.value ? "var(--accent-wash)" : "var(--surface)",
										color: "var(--fg-2)",
										cursor: "pointer",
										font: "500 13px/1 var(--font-body)",
									}}
								>
									<span style={{ color: "var(--fg)", fontWeight: 600 }}>
										{option.labelKey ? t(option.labelKey) : option.label}
									</span>
									{(() => {
										const dims = tierOutputDims(option.value);
										const isUpscale =
											option.value !== "source" &&
											smallestSource !== null &&
											wouldUpscale(dims, smallestSource);
										return (
											<span
												style={{
													font: "500 10.5px/1.2 var(--font-body)",
													color: isUpscale ? "var(--warn)" : "var(--muted)",
												}}
											>
												{dims.width} × {dims.height}
												{isUpscale ? ` · ${t("exportDialog.qualityUpscaleWarning")}` : ""}
											</span>
										);
									})()}
								</button>
							))}
						</div>

						<div
							style={{
								font: "500 11px/1 var(--font-body)",
								textTransform: "uppercase",
								letterSpacing: "0.06em",
								color: "var(--muted)",
								marginTop: 12,
								marginBottom: 8,
							}}
						>
							{t("exportDialog.quality")}
						</div>
						<div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
							{COMPRESSION_OPTIONS.map((option) => {
								const optionBitrate = tierOutputDims(resolution, option.value).bitrate;
								const active = compression === option.value;
								return (
									<button
										type="button"
										key={option.value}
										disabled={isBusy}
										onClick={() => {
											setCompression(option.value);
											saveUserPreferences({ exportCompression: option.value });
										}}
										style={{
											...segStyle(active),
											height: "auto",
											padding: "8px 6px",
											display: "flex",
											flexDirection: "column",
											alignItems: "center",
											justifyContent: "center",
											gap: 2,
										}}
									>
										<span>{t(option.labelKey)}</span>
										<span
											style={{
												font: "500 10.5px/1 var(--font-body)",
												opacity: active ? 0.8 : 0.65,
											}}
										>
											{formatBitrateMbps(optionBitrate)}
										</span>
									</button>
								);
							})}
						</div>
						<div
							style={{
								display: "grid",
								gridTemplateColumns: "1fr",
								gap: 12,
								marginTop: 12,
							}}
						>
							<div>
								<div
									style={{
										font: "500 11px/1 var(--font-body)",
										textTransform: "uppercase",
										letterSpacing: "0.06em",
										color: "var(--muted)",
										marginBottom: 8,
									}}
								>
									{t("exportDialog.frameRate")}
								</div>
								<div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
									{([24, 30, 60] as const).map((r) => (
										<button
											type="button"
											key={r}
											disabled={isBusy}
											onClick={() => {
												setFps(r);
												saveUserPreferences({ exportFrameRate: r });
											}}
											style={segStyle(fps === r)}
										>
											{r}
										</button>
									))}
								</div>
							</div>
							<details>
								<summary
									style={{
										font: "500 11px/1 var(--font-body)",
										textTransform: "uppercase",
										letterSpacing: "0.06em",
										color: "var(--muted)",
										marginBottom: 8,
										cursor: "pointer",
									}}
								>
									{t("exportDialog.codec")}
								</summary>
								<div
									style={{
										display: "grid",
										gridTemplateColumns: "repeat(2, 1fr)",
										gap: 6,
									}}
								>
									{(
										[
											["h264", "H.264"],
											["h265", "H.265"],
											// VP9 has no AMF hardware encoder on this GPU — the native pipeline
											// (the only MP4 export path now) rejects it outright (tested: a
											// software libvpx-vp9 fallback worked but was too slow to ship).
											// Hidden here rather than left selectable-then-erroring.
										] as Array<[ExportVideoCodec, string]>
									).map(([value, label]) => (
										<button
											type="button"
											key={value}
											disabled={isBusy}
											onClick={() => {
												setCodec(value);
												saveUserPreferences({ exportCodec: value });
											}}
											style={segStyle(codec === value)}
											title={
												value === "h264"
													? t("exportDialog.codecBestCompatibility")
													: t("exportDialog.codecMaySupportVary")
											}
										>
											{label}
										</button>
									))}
								</div>
							</details>
						</div>
						<div
							style={{
								marginTop: 10,
								font: "500 11px/1.4 var(--font-mono)",
								color: "var(--muted)",
							}}
						>
							{selectedMp4Settings.width} × {selectedMp4Settings.height}
							{estimatedMaxOutputSizeMb !== null ? ` · ≈ ${estimatedMaxOutputSizeMb} MB` : ""}
						</div>
					</section>
				) : (
					<section style={{ display: "flex", flexDirection: "column", gap: 12 }}>
						<div>
							<div
								style={{
									font: "500 11px/1 var(--font-body)",
									textTransform: "uppercase",
									letterSpacing: "0.06em",
									color: "var(--muted)",
									marginBottom: 8,
								}}
							>
								{t("exportDialog.frameRate")}
							</div>
							<div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
								{GIF_FRAME_RATES.map((r) => (
									<button
										type="button"
										key={r.value}
										disabled={isBusy}
										onClick={() => {
											setGifFrameRate(r.value);
											saveUserPreferences({ exportGifFrameRate: r.value });
										}}
										style={segStyle(gifFrameRate === r.value)}
									>
										{r.value} FPS
									</button>
								))}
							</div>
						</div>
						<div>
							<div
								style={{
									font: "500 11px/1 var(--font-body)",
									textTransform: "uppercase",
									letterSpacing: "0.06em",
									color: "var(--muted)",
									marginBottom: 8,
								}}
							>
								{t("exportDialog.size")}
							</div>
							<div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
								{(Object.keys(GIF_SIZE_PRESETS) as GifSizePreset[]).map((s) => (
									<button
										type="button"
										key={s}
										disabled={isBusy}
										onClick={() => {
											setGifSize(s);
											saveUserPreferences({ exportGifSize: s });
										}}
										style={segStyle(gifSize === s)}
									>
										{GIF_SIZE_PRESETS[s].label}
									</button>
								))}
							</div>
						</div>
						<div className={styles.paneRow} style={{ margin: 0 }}>
							<span className="label">{t("exportDialog.loopGif")}</span>
							<button
								type="button"
								className={`${styles.toggle} ${gifLoop ? styles.isOn : ""}`}
								aria-pressed={gifLoop}
								disabled={isBusy}
								onClick={() => {
									setGifLoop((v) => {
										const next = !v;
										saveUserPreferences({ exportGifLoop: next });
										return next;
									});
								}}
							/>
						</div>
						<div
							style={{
								font: "500 11px/1.4 var(--font-mono)",
								color: "var(--muted)",
								letterSpacing: "0.04em",
							}}
						>
							{resolvedGifDims.width && resolvedGifDims.height
								? `${resolvedGifDims.width} × ${resolvedGifDims.height} · `
								: ""}
							{gifFrameRate} FPS · {gifSizeLabel} ·{" "}
							{gifLoop ? t("exportDialog.loopOn") : t("exportDialog.loopOff")}
						</div>
					</section>
				)}

				<ProgressBlock
					phase={phase}
					progress={progress}
					error={error}
					pct={pct}
					savedPath={savedPath}
					elapsedSec={elapsedSec}
				/>

				{cpuCompositor && phase !== "done" && (
					// Placed next to the export button, not in a toast: it has to land while
					// the user is still deciding. A CPU export renders every effect correctly
					// but takes minutes rather than seconds, and an unexplained ten-minute
					// wait reads as a hang.
					<p
						data-testid="export-cpu-warning"
						style={{
							margin: "0 0 4px",
							fontSize: "0.8125rem",
							lineHeight: 1.4,
							color: "var(--text-muted, rgb(0 0 0 / 0.65))",
						}}
					>
						{t("cpuCompositor.exportWarning")}
					</p>
				)}

				<div
					style={{
						display: "flex",
						justifyContent: "flex-end",
						gap: 8,
						paddingTop: 12,
						borderTop: "1px solid var(--border-soft)",
					}}
				>
					<button
						type="button"
						className={`${styles.btn} ${styles.btnSecondary}`}
						onClick={handleCancelOrClose}
						disabled={phase === "configuring" || phase === "writing" || cancelling}
					>
						{phase === "done"
							? t("exportDialog.close")
							: cancelling
								? t("exportDialog.cancelling")
								: t("exportDialog.cancel")}
					</button>
					<button
						type="button"
						className={`${styles.btn} ${styles.btnPrimary}`}
						onClick={handleStart}
						disabled={isBusy || !document}
					>
						{isBusy ? (
							<>
								<Loader2 size={14} className="animate-spin" />
								{phase === "rendering"
									? t("exportDialog.rendering")
									: phase === "writing"
										? t("exportDialog.saving")
										: t("exportDialog.starting")}
							</>
						) : (
							<>
								<Download size={14} />
								{format === "gif" ? t("exportDialog.exportGif") : t("exportDialog.exportMp4")}
							</>
						)}
					</button>
				</div>
			</div>
		</ModalShell>
	);
}

function FormatToggle({
	active,
	label,
	icon,
	onClick,
	disabled,
}: {
	active: boolean;
	label: string;
	icon: React.ReactNode;
	onClick: () => void;
	disabled?: boolean;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onClick}
			style={{
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				gap: 8,
				padding: "12px 16px",
				border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
				borderRadius: 10,
				background: active ? "var(--accent-wash)" : "var(--surface)",
				// Selection is conveyed by border + wash background (like the quality
				// cards below), not by swapping text color -- `--accent-on` is meant
				// for text on a SOLID accent fill, and paired with the near-transparent
				// `--accent-wash` it read as near-invisible dark-on-dark text.
				color: "var(--fg)",
				cursor: "pointer",
				font: "600 14px/1 var(--font-body)",
			}}
		>
			{icon}
			{label}
		</button>
	);
}

function ProgressBlock({
	phase,
	progress,
	error,
	pct,
	savedPath,
	elapsedSec,
}: {
	phase: Phase;
	progress: ExportProgress | null;
	error: string | null;
	pct: number;
	savedPath: string | null;
	elapsedSec: number | null;
}) {
	const t = useScopedT("editor");
	if (phase === "idle" || phase === "configuring") {
		return (
			<div
				style={{
					padding: "16px",
					border: "1px solid var(--border)",
					borderRadius: 10,
					background: "var(--surface-1)",
					color: "var(--muted)",
					font: "500 12px var(--font-body)",
					textAlign: "center",
				}}
			>
				{t("exportDialog.pickFormatAndExport")}
			</div>
		);
	}
	if (phase === "done") {
		return (
			<div
				style={{
					padding: "14px 16px",
					border: "1px solid var(--brand)",
					borderRadius: 10,
					background: "var(--success-soft)",
					color: "var(--fg-2)",
					font: "500 12px var(--font-body)",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 12,
				}}
			>
				<div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
					<div style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
						{t("exportDialog.savedTo")}{" "}
						<span style={{ fontFamily: "var(--font-mono)" }}>{savedPath}</span>
					</div>
					{elapsedSec !== null ? (
						<div
							style={{
								font: "500 11px/1.2 var(--font-mono)",
								color: "var(--muted)",
							}}
						>
							{t("exportDialog.elapsedTime", { duration: formatElapsedDuration(elapsedSec) })}
						</div>
					) : null}
				</div>
				{savedPath ? (
					<button
						type="button"
						className={`${styles.btn} ${styles.btnSecondary}`}
						style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6 }}
						onClick={() => {
							void window.electronAPI?.revealInFolder?.(savedPath).catch((err) => {
								console.warn("[export] failed to reveal the file in its folder:", err);
							});
						}}
					>
						<FolderOpen size={13} />
						{t("exportDialog.showInFolder")}
					</button>
				) : null}
			</div>
		);
	}
	if (phase === "error") {
		return (
			<div
				style={{
					padding: "16px",
					border: "1px solid var(--danger)",
					borderRadius: 10,
					background: "var(--danger-soft)",
					color: "var(--danger)",
					font: "500 12px var(--font-body)",
				}}
			>
				{error ?? t("exportDialog.exportFailedGeneric")}
			</div>
		);
	}
	const current = progress?.currentFrame ?? 0;
	const total = progress?.totalFrames ?? 0;
	const eta = progress?.estimatedTimeRemaining ?? 0;
	return (
		<div
			style={{
				padding: "12px 14px",
				border: "1px solid var(--border)",
				borderRadius: 10,
				background: "var(--surface-1)",
				display: "flex",
				flexDirection: "column",
				gap: 8,
			}}
		>
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
				}}
			>
				<span style={{ font: "500 12px var(--font-body)", color: "var(--fg-2)" }}>
					{phase === "writing" ? t("exportDialog.writingFile") : t("exportDialog.renderingFrames")}
				</span>
				<span
					style={{
						font: "500 12px/1 var(--font-mono)",
						color: "var(--brand)",
					}}
				>
					{Math.round(pct)}%
				</span>
			</div>
			<div
				style={{
					position: "relative",
					height: 8,
					background: "var(--surface-3)",
					borderRadius: 999,
					overflow: "hidden",
				}}
			>
				<div
					style={{
						position: "absolute",
						inset: 0,
						width: `${Math.max(0, Math.min(100, pct))}%`,
						background: "var(--brand)",
						transition: "width 200ms var(--ease)",
					}}
				/>
			</div>
			<div
				style={{
					font: "500 11px/1.4 var(--font-mono)",
					color: "var(--muted)",
					letterSpacing: "0.04em",
				}}
			>
				{total > 0
					? t("exportDialog.framesEta", { current, total, eta: Math.max(0, Math.round(eta)) })
					: t("exportDialog.preparingEncoder")}
			</div>
		</div>
	);
}

function segStyle(active: boolean): React.CSSProperties {
	return {
		padding: "8px 10px",
		border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
		borderRadius: 8,
		background: active ? "var(--brand)" : "var(--bg)",
		color: active ? "var(--accent-on)" : "var(--fg-2)",
		cursor: "pointer",
		font: "500 12px/1 var(--font-body)",
	};
}
