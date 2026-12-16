// Portrait (人像抠图) inspector pane.
//
// This pane owns the user-facing intent (mode, blur, virtual background, outline)
// and the one-shot matte generation request. It never runs inference itself and
// never blocks playback while a matte is being generated: the underlying DOM
// camera video keeps playing untouched until a finished matte is attached.

import {
	CircleDashed,
	CircleOff,
	Droplets,
	Image as ImageIcon,
	Loader2,
	ScanFace,
	Upload,
	UserRound,
	X,
} from "lucide-react";
import { type ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useScopedT } from "@/contexts/I18nContext";
import type { PortraitBackgroundMode } from "@/lib/ai-edition/portrait/config";
import { attachPortraitMatte, portraitSource } from "@/lib/ai-edition/portrait/source";
import { useProjectStore } from "@/lib/ai-edition/store/projectStore";
import {
	useEditorSettingsActions,
	useEditorSettingsValue,
} from "@/lib/ai-edition/store/useEditorSettings";
import { locateVirtualPosition } from "@/lib/ai-edition/timeline/virtual-preview";
import { resolveImageWallpaperUrl, WALLPAPER_THUMB_PATHS } from "@/lib/wallpaper";
import { nativeBridgeClient } from "@/native/client";
import type { MatteCapabilities, MatteProgressEvent } from "@/native/contracts";
import styles from "./PortraitPane.module.css";
import { Pane, Toggle } from "./RightPanes";

const OUTLINE_SWATCHES: readonly string[] = [
	"#ffffff",
	"#16171d",
	"#7366ff",
	"#facc15",
	"#f43f5e",
	"#3b82f6",
	"#a855f7",
];

const VIRTUAL_BG_PRESETS: readonly string[] = [
	"#16171d",
	"#1e293b",
	"#f4f4f5",
	"linear-gradient(135deg, #16171d, #7366ff)",
	"linear-gradient(135deg, #1e1b4b, #3b82f6)",
	"linear-gradient(135deg, #31102f, #f43f5e)",
];

const MODE_OPTIONS: ReadonlyArray<{
	value: PortraitBackgroundMode;
	icon: typeof CircleOff;
}> = [
	{ value: "none", icon: CircleOff },
	{ value: "cutout", icon: UserRound },
	{ value: "blur", icon: Droplets },
	{ value: "virtual", icon: ImageIcon },
];

function rangeFillBackground(value: number, min: number, max: number): string {
	const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
	return `linear-gradient(to right, var(--brand) 0%, var(--brand) ${pct}%, color-mix(in srgb, var(--fg) 14%, transparent) ${pct}%, color-mix(in srgb, var(--fg) 14%, transparent) 100%)`;
}

export function PortraitPane() {
	const ts = useScopedT("settings");
	const document = useProjectStore((state) => state.document);
	const currentTimeSec = useProjectStore((state) => state.currentTimeSec);
	const cameraOnly = useEditorSettingsValue((settings) => settings.recordingMode === "camera-only");
	const { set, setLive, commit } = useEditorSettingsActions();

	const mode = useEditorSettingsValue((settings) => settings.portraitMode);
	const blurStrength = useEditorSettingsValue((settings) => settings.portraitBlurStrength);
	const virtualBackground = useEditorSettingsValue(
		(settings) => settings.portraitVirtualBackground,
	);
	const outlineEnabled = useEditorSettingsValue((settings) => settings.portraitOutlineEnabled);
	const outlineColor = useEditorSettingsValue((settings) => settings.portraitOutlineColor);
	const outlineWidth = useEditorSettingsValue((settings) => settings.portraitOutlineWidth);

	const [capabilities, setCapabilities] = useState<MatteCapabilities | null>(null);
	const [progress, setProgress] = useState<MatteProgressEvent | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const jobIdRef = useRef<string | null>(null);
	const runningRef = useRef(false);
	const mountedRef = useRef(true);
	const fileInputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		let alive = true;
		if (!window.electronAPI?.invokeNativeBridge) {
			// Plain jsdom / browser render: no native engine to probe. Set the
			// disabled state synchronously so tests don't get a late state update.
			setCapabilities({ engine: null, available: false, reason: "", modelReady: false });
			return () => {
				alive = false;
			};
		}
		void nativeBridgeClient.matte
			.getCapabilities()
			.then((caps) => {
				if (alive) setCapabilities(caps);
			})
			.catch((cause: unknown) => {
				if (alive) {
					setCapabilities({
						engine: null,
						available: false,
						reason: cause instanceof Error ? cause.message : String(cause),
						modelReady: false,
					});
				}
			});
		return () => {
			alive = false;
		};
	}, []);

	useEffect(() => {
		const api = window.electronAPI;
		if (!api?.onMatteProgress) return;
		return api.onMatteProgress((event) => {
			if (!runningRef.current) return;
			if (jobIdRef.current === null) jobIdRef.current = event.jobId;
			if (event.jobId === jobIdRef.current && mountedRef.current) setProgress(event);
		});
	}, []);

	const active = useMemo(() => {
		if (!document) return null;
		const position = locateVirtualPosition(document.timeline.clips, currentTimeSec);
		if (!position) return null;
		const asset = document.assets.find((item) => item.id === position.clip.assetId);
		if (!asset) return null;
		// When there is no separate visible webcam track (e.g. camera-only recordings or
		// imported talking-head videos), target the main video track for portrait matting.
		const useMain = cameraOnly || !asset.cameraTrack?.visible;
		return portraitSource(asset, useMain);
	}, [document, currentTimeSec, cameraOnly]);

	const outlineDisabled = mode === "none";
	const matteReady = Boolean(active?.mattePath);
	const generationBlocked = capabilities !== null && !capabilities.available;
	const percent = progress?.percent ?? 0;

	const generate = async () => {
		if (!active || !document || runningRef.current || generationBlocked) return;
		setBusy(true);
		setError(null);
		setProgress(null);
		jobIdRef.current = null;
		runningRef.current = true;
		try {
			const result = await nativeBridgeClient.matte.generate(active.sourcePath);
			const state = useProjectStore.getState();
			const latest = state.document;
			if (!latest || latest.project.id !== document.project.id) return;
			const next = attachPortraitMatte(latest, active, result);
			if (!next) return;
			state.setDocument(next);
			await state.saveDocument(next);
			toast.success(ts("portrait.matte.done"));
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : String(cause);
			if (mountedRef.current) setError(message);
			toast.error(message);
		} finally {
			runningRef.current = false;
			jobIdRef.current = null;
			if (mountedRef.current) {
				setBusy(false);
				setProgress(null);
			}
		}
	};

	const cancel = async () => {
		const jobId = jobIdRef.current;
		if (!jobId) return;
		try {
			await nativeBridgeClient.matte.cancel(jobId);
		} catch (cause) {
			toast.error(cause instanceof Error ? cause.message : String(cause));
		}
	};

	const pickImage = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file) return;
		const reader = new FileReader();
		reader.onload = () => {
			if (typeof reader.result === "string") void set({ portraitVirtualBackground: reader.result });
		};
		reader.onerror = () => toast.error(ts("portrait.virtual.readFailed"));
		reader.readAsDataURL(file);
	};

	const blurPct = Math.round(blurStrength * 100);
	const isCustomOutlineColor = !OUTLINE_SWATCHES.includes(outlineColor.toLowerCase());

	return (
		<Pane title={ts("portrait.title")} icon={<ScanFace size={14} />} helpText={ts("portrait.help")}>
			<div className={styles.body}>
				{/* ── Background Mode (2×2 icon cards) ── */}
				<div className={styles.section}>
					<div className={styles.sectionHeader}>
						<span className={styles.sectionTitle}>{ts("portrait.mode.title")}</span>
					</div>
					<div className={styles.modeGrid} role="tablist">
						{MODE_OPTIONS.map(({ value, icon: Icon }) => {
							const activeMode = mode === value;
							return (
								<button
									type="button"
									key={value}
									role="tab"
									aria-selected={activeMode}
									className={
										activeMode ? `${styles.modeCard} ${styles.modeCardActive}` : styles.modeCard
									}
									onClick={async () => {
										await set({ portraitMode: value });
										if (value !== "none" && !matteReady) await generate();
									}}
								>
									<span className={styles.modeIcon}>
										<Icon size={13} />
									</span>
									<span className={styles.modeLabel}>{ts(`portrait.mode.${value}`)}</span>
								</button>
							);
						})}
					</div>
				</div>

				{/* ── Blur Strength (when blur mode is active) ── */}
				{mode === "blur" ? (
					<div className={styles.card}>
						<div className={styles.sliderBlock}>
							<div className={styles.sliderHead}>
								<span className={styles.sliderLabel}>{ts("portrait.blur.title")}</span>
								<span className={styles.sliderValue}>{blurPct}%</span>
							</div>
							<input
								type="range"
								className={styles.rangeInput}
								min={0}
								max={100}
								step={1}
								value={blurPct}
								style={{ background: rangeFillBackground(blurPct, 0, 100) }}
								onChange={(e) => setLive({ portraitBlurStrength: Number(e.target.value) / 100 })}
								onPointerUp={() => void commit()}
								onKeyUp={() => void commit()}
							/>
						</div>
					</div>
				) : null}

				{/* ── Virtual Background (when virtual mode is active) ── */}
				{mode === "virtual" ? (
					<div className={styles.card}>
						<div className={styles.cardHeader}>
							<span className={styles.cardTitleRow}>
								<ImageIcon size={13} className={styles.cardTitleIcon} />
								{ts("portrait.virtual.title")}
							</span>
						</div>
						<div className={styles.virtualPresetRow}>
							{VIRTUAL_BG_PRESETS.map((preset) => {
								const selected = virtualBackground === preset;
								return (
									<button
										type="button"
										key={preset}
										className={
											selected
												? `${styles.virtualSwatch} ${styles.virtualSwatchActive}`
												: styles.virtualSwatch
										}
										style={{ background: preset }}
										aria-label={preset}
										onClick={() => void set({ portraitVirtualBackground: preset })}
									/>
								);
							})}
						</div>
						<div className={styles.bgThumbGrid}>
							{WALLPAPER_THUMB_PATHS.slice(0, 8).map((thumb) => {
								let url = "";
								try {
									url = resolveImageWallpaperUrl(thumb);
								} catch {
									return null;
								}
								const full = thumb.replace("/thumbs/", "/");
								const selected = virtualBackground === full;
								return (
									<button
										type="button"
										key={thumb}
										className={
											selected ? `${styles.bgThumb} ${styles.bgThumbActive}` : styles.bgThumb
										}
										onClick={() => void set({ portraitVirtualBackground: full })}
									>
										<img src={url} alt="" />
									</button>
								);
							})}
						</div>
						<button
							type="button"
							className={styles.uploadAction}
							onClick={() => fileInputRef.current?.click()}
						>
							<Upload size={12} />
							{ts("portrait.virtual.upload")}
						</button>
						<input
							ref={fileInputRef}
							type="file"
							accept="image/*"
							style={{ display: "none" }}
							onChange={pickImage}
						/>
					</div>
				) : null}

				{/* ── Portrait Outline (unified card) ── */}
				<div className={outlineDisabled ? `${styles.card} ${styles.cardDisabled}` : styles.card}>
					<div className={styles.cardHeader}>
						<span className={styles.cardTitleRow}>
							<CircleDashed size={13} className={styles.cardTitleIcon} />
							{ts("portrait.outline.title")}
						</span>
						<Toggle
							checked={outlineEnabled}
							disabled={outlineDisabled}
							onChange={(next) => void set({ portraitOutlineEnabled: next })}
						/>
					</div>

					{!outlineDisabled && outlineEnabled ? (
						<>
							<div className={styles.divider} />
							<div className={styles.colorBlock}>
								<div className={styles.sliderHead}>
									<span className={styles.sliderLabel}>{ts("portrait.outline.color")}</span>
									<span className={styles.hexBadge}>{outlineColor}</span>
								</div>
								<div className={styles.swatchRow}>
									{OUTLINE_SWATCHES.map((hex) => {
										const selected = outlineColor.toLowerCase() === hex;
										return (
											<button
												type="button"
												key={hex}
												className={
													selected ? `${styles.swatch} ${styles.swatchActive}` : styles.swatch
												}
												style={{ backgroundColor: hex }}
												aria-label={hex}
												onClick={() => void set({ portraitOutlineColor: hex })}
											/>
										);
									})}
									<label
										className={
											isCustomOutlineColor
												? `${styles.customColorWrap} ${styles.customColorWrapActive}`
												: styles.customColorWrap
										}
										title={ts("portrait.outline.color")}
									>
										<span
											className={styles.customColorInner}
											style={{ backgroundColor: outlineColor }}
										/>
										<input
											type="color"
											className={styles.customColorInput}
											value={outlineColor}
											onChange={(event) => void set({ portraitOutlineColor: event.target.value })}
										/>
									</label>
								</div>
							</div>

							<div className={styles.sliderBlock}>
								<div className={styles.sliderHead}>
									<span className={styles.sliderLabel}>{ts("portrait.outline.width")}</span>
									<span className={styles.sliderValue}>{outlineWidth}px</span>
								</div>
								<input
									type="range"
									className={styles.rangeInput}
									min={0}
									max={24}
									step={1}
									value={outlineWidth}
									style={{ background: rangeFillBackground(outlineWidth, 0, 24) }}
									onChange={(e) => setLive({ portraitOutlineWidth: Number(e.target.value) })}
									onPointerUp={() => void commit()}
									onKeyUp={() => void commit()}
								/>
							</div>
						</>
					) : null}
				</div>

				{/* ── Alpha Matte Status ── */}
				<div className={styles.statusCard}>
					<div className={styles.statusRow}>
						<span
							className={
								busy
									? `${styles.statusDot} ${styles.statusDotBusy}`
									: matteReady
										? `${styles.statusDot} ${styles.statusDotReady}`
										: styles.statusDot
							}
						/>
						<span className={styles.statusText}>{ts("portrait.matte.title")}</span>
					</div>

					{!active ? (
						<p className={styles.statusSub}>{ts("portrait.matte.noCamera")}</p>
					) : matteReady ? (
						<p className={styles.statusSub}>{ts("portrait.matte.ready")}</p>
					) : (
						<>
							<p className={styles.statusSub}>{ts("portrait.matte.missing")}</p>
							{busy ? (
								<div className={styles.progressWrap}>
									<div className={styles.progressHead}>
										<span>
											<Loader2
												size={11}
												className={styles.spin}
												style={{ display: "inline", marginRight: 5 }}
											/>
											{progress
												? ts(`portrait.matte.${progress.phase}`)
												: ts("portrait.matte.generating")}
										</span>
										<span className={styles.hexBadge}>{Math.round(percent)}%</span>
									</div>
									<div className={styles.progressTrack}>
										<div
											className={styles.progressFill}
											style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
										/>
									</div>
									<button type="button" className={styles.cancelBtn} onClick={() => void cancel()}>
										<X size={11} />
										{ts("portrait.matte.cancel")}
									</button>
								</div>
							) : (
								<button
									type="button"
									className={styles.primaryBtn}
									disabled={busy || generationBlocked}
									onClick={() => void generate()}
								>
									<ScanFace size={13} />
									{ts("portrait.matte.generate")}
								</button>
							)}
							{generationBlocked && capabilities?.reason ? (
								<p className={styles.statusSub}>{capabilities.reason}</p>
							) : null}
							{error ? <p className={styles.errorBanner}>{error}</p> : null}
						</>
					)}
				</div>
			</div>
		</Pane>
	);
}
