import {
	Activity,
	Box,
	Captions as CaptionsIcon,
	ChevronRight,
	FileText,
	Grid3x3,
	GripVertical,
	Maximize2,
	Plus,
	RotateCcw,
	ScanFace,
	Scissors,
	SlidersHorizontal,
	Trash2,
	X,
	ZoomIn,
} from "lucide-react";
import type { ComponentProps } from "react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { parseCustomPlaybackSpeedInput } from "@/components/video-editor/customPlaybackSpeed";
import {
	MAX_PLAYBACK_SPEED,
	SPEED_OPTIONS,
	ZOOM_DEPTH_SCALES,
} from "@/components/video-editor/types";
import { useScopedT } from "@/contexts/I18nContext";
import {
	hasTextBackground,
	setTextBackgroundColor,
	textBackgroundColor,
	toggleTextBackground,
} from "@/lib/ai-edition/annotations/background";
import {
	type AnnotationTextAnimation,
	TEXT_ANIMATION_VALUES,
} from "@/lib/ai-edition/annotations/textAnimation";
import type { MotionGraphicPropDef } from "@/lib/ai-edition/motion-graphics/engine";
import type { AxcutAnnotationRegion } from "@/lib/ai-edition/schema";
import { rafCoalesce } from "@/lib/ai-edition/store/rafCoalesce";
import {
	useEditorSettings,
	useEditorSettingsValue,
} from "@/lib/ai-edition/store/useEditorSettings";
import type { useTimeline } from "@/lib/ai-edition/store/useTimeline";
import {
	MOSAIC_BORDER_RADIUS_BOUNDS,
	MOSAIC_DRAG_MIME,
	MOSAIC_INTENSITY_BOUNDS,
	MOSAIC_MIN_SIZE_PCT,
	MOSAIC_SHAPES,
	MOSAIC_STYLES,
	type MosaicConfig,
	type MosaicStyle,
} from "@/lib/ai-edition/timeline/mosaic";
import {
	TILT_3D_ANGLE_BOUNDS,
	TILT_3D_PRESET_ORDER,
	TILT_3D_PRESETS,
	TILT_3D_SCALE_BOUNDS,
	TILT_3D_TRANSLATE_BOUNDS,
	type Tilt3DConfig,
	ZERO_TILT_3D_CONFIG,
} from "@/lib/ai-edition/timeline/tilt3d";
import { coalescedTrimGroups } from "@/lib/ai-edition/timeline/trim-mapping";
import { effectiveZoomFocusMode } from "@/lib/ai-edition/timeline/zoom-focus-mode";
import { TRANSCRIPTION_FEATURE_ENABLED } from "@/lib/featureFlags";
import { CaptionsPane } from "../CaptionsPane";
import { ColorField } from "../ColorField";
import { PortraitPane } from "../PortraitPane";
import {
	AnimationPane,
	CursorPane,
	LayoutPane,
	SliderCell,
	Toggle,
	TranscriptPane,
	VideoAppearancePane,
} from "../RightPanes";
import styles from "./EditorShellV4.module.css";
import { PreviewToolbar } from "./PreviewToolbar";

type TimelineApi = ReturnType<typeof useTimeline>;

export type Facet =
	| "background"
	| "effects"
	| "portrait"
	| "layout"
	| "cursor"
	| "animation"
	| "tilt3d"
	| "mosaic"
	| "captions"
	| "transcript";

type FacetGroup = "visual" | "motion" | "text";

const FACETS: Array<{
	id: Facet;
	labelKey: string;
	icon: typeof SlidersHorizontal;
	group: FacetGroup;
}> = [
	{ id: "effects", labelKey: "effects.title", icon: SlidersHorizontal, group: "visual" },
	{ id: "portrait", labelKey: "portrait.title", icon: ScanFace, group: "visual" },
	{ id: "animation", labelKey: "animation.title", icon: Activity, group: "motion" },
	...(TRANSCRIPTION_FEATURE_ENABLED
		? [
				{
					id: "captions" as const,
					labelKey: "facets.captions",
					icon: CaptionsIcon,
					group: "text" as const,
				},
				{
					id: "transcript" as const,
					labelKey: "facets.transcript",
					icon: FileText,
					group: "text" as const,
				},
			]
		: []),
];

type VisualSubTab = "appearance" | "layout";
type MotionSubTab = "animation" | "cursor" | "tilt3d" | "mosaic";

function resolvePrimaryFacet(facet: Facet): Facet {
	if (facet === "background" || facet === "layout") return "effects";
	if (facet === "cursor" || facet === "tilt3d" || facet === "mosaic") return "animation";
	if (!TRANSCRIPTION_FEATURE_ENABLED && (facet === "captions" || facet === "transcript")) {
		return "effects";
	}
	return facet;
}

type TranscriptProps = ComponentProps<typeof TranscriptPane>;

interface FloatingInspectorProps {
	facet: Facet;
	open: boolean;
	onFacetChange: (facet: Facet) => void;
	onToggleOpen: () => void;
	transcriptProps: TranscriptProps;
	/** Drives the selected-element settings pane (zoom/speed/annotation/trim) —
	 * takes over the inspector, forcing it open, whenever a timeline region is
	 * selected. Clicking elsewhere on the timeline clears the selection
	 * (see V4Timeline's empty-area click handler) which closes this pane. */
	tl: TimelineApi;
	canCrop?: boolean;
	onCrop?: () => void;
}

export function FloatingInspector({
	facet,
	open,
	onFacetChange,
	onToggleOpen,
	transcriptProps,
	tl,
	canCrop = false,
	onCrop,
}: FloatingInspectorProps) {
	const ts = useScopedT("settings");
	const selection = tl.selection;
	const effectiveOpen = open || selection !== null;
	// A camera-only (口播) take has no cursor telemetry at all, so the cursor
	// sub-tab inside the motion facet is omitted for those projects.
	const isCameraOnly = useEditorSettingsValue(
		(settings) => settings.recordingMode === "camera-only",
	);
	const visibleFacet = resolvePrimaryFacet(facet);
	return (
		<div className={styles.inspectorWrap}>
			{effectiveOpen ? (
				<div className={styles.inspector}>
					{selection ? (
						<SelectionPane tl={tl} onClose={() => tl.clearSelection()} />
					) : (
						<FacetBody
							facet={visibleFacet}
							rawFacet={facet}
							isCameraOnly={isCameraOnly}
							canCrop={canCrop}
							onCrop={onCrop}
							onCollapse={onToggleOpen}
							transcriptProps={transcriptProps}
							tl={tl}
						/>
					)}
				</div>
			) : null}
			<div className={styles.facetRail} data-open={effectiveOpen ? "true" : "false"}>
				{FACETS.map(({ id, labelKey, icon: Icon, group }, index) => {
					const label = ts(labelKey);
					const prevGroup = index > 0 ? FACETS[index - 1].group : group;
					return (
						<div key={id} style={{ display: "contents" }}>
							{index > 0 && prevGroup !== group ? (
								<div className={styles.facetSep} role="separator" aria-hidden="true" />
							) : null}
							<button
								type="button"
								title={label}
								aria-label={label}
								aria-pressed={!selection && open && visibleFacet === id}
								onClick={() => {
									// Switching facets while an element is selected should show
									// the facet, not leave the selection pane on top of it.
									if (selection) tl.clearSelection();
									if (visibleFacet === id && open) {
										onToggleOpen();
									} else {
										onFacetChange(id);
									}
								}}
							>
								<Icon size={16} />
								<span className={styles.facetBtnLabel}>{label}</span>
							</button>
						</div>
					);
				})}
			</div>
		</div>
	);
}

function paneHeader(icon: React.ReactNode, title: string, onClose: () => void, closeLabel: string) {
	return (
		<header className={styles.inspectorHeader}>
			<span className={styles.inspectorHeaderIcon}>{icon}</span>
			<h2 className={styles.inspectorHeaderTitle}>{title}</h2>
			<button
				type="button"
				title={closeLabel}
				aria-label={closeLabel}
				onClick={onClose}
				className={styles.inspectorCloseBtn}
			>
				<X size={15} />
			</button>
		</header>
	);
}

function paneRow(label: string, control: React.ReactNode) {
	return (
		<div className={styles.inspectorRow}>
			<span className={styles.inspectorRowLabel}>{label}</span>
			{control}
		</div>
	);
}

type AnnotationKind = AxcutAnnotationRegion["type"];
type ArrowDirectionKind = NonNullable<AxcutAnnotationRegion["figureData"]>["arrowDirection"];

/** Les huit directions de `ArrowSvgs.tsx`, dans l'ordre où elles y sont définies. */
const ARROW_DIRECTIONS: ArrowDirectionKind[] = [
	"up",
	"down",
	"left",
	"right",
	"up-right",
	"up-left",
	"down-right",
	"down-left",
];

/** Défauts du schéma, pour compléter un `blurData` absent sans écraser ce qui existe. */
const BLUR_DEFAULTS = {
	type: "mosaic",
	shape: "rectangle",
	color: "white",
	intensity: 12,
	blockSize: 12,
} as const;

/**
 * Patch à appliquer quand l'utilisateur change le type d'une annotation.
 *
 * `content` est un slot UNIQUE partagé par le texte et l'image : la zone de saisie y écrit, et le
 * rendu d'image y lit une data URL. Changer de type sans déplacer la valeur déversait donc le
 * base64 de l'image, souvent plusieurs mégaoctets, dans le champ texte. Chaque contenu est rangé
 * dans son slot typé (`textContent` / `imageContent`) en sortant et restauré en entrant, si bien
 * qu'un aller-retour entre deux types ne perd rien.
 */
function convertAnnotationKind(
	region: AxcutAnnotationRegion,
	next: AnnotationKind,
	motionLabel: string,
	titleLabel: string,
): Partial<AxcutAnnotationRegion> {
	if (region.type === next) return {};
	const parked: Partial<AxcutAnnotationRegion> =
		region.type === "text"
			? { textContent: region.content ?? "" }
			: region.type === "image"
				? { imageContent: region.content ?? "" }
				: {};
	// Flèche et flou n'ont pas de contenu : on vide `content` plutôt que d'y laisser traîner le
	// texte ou le base64 du type précédent.
	const restored =
		next === "text"
			? (region.textContent ?? "")
			: next === "image"
				? (region.imageContent ?? "")
				: next === "motion-graphic"
					? (region.motionGraphicData?.title ?? region.content ?? motionLabel)
					: "";
	if (next === "motion-graphic") {
		return {
			...parked,
			type: next,
			content: restored,
			motionGraphicData: region.motionGraphicData ?? {
				title: restored || motionLabel,
				html: `<div class="card">{{title}}</div>`,
				css: `.card { padding: 14px 22px; border-radius: 14px; background: rgba(14,18,30,0.88); border: 1px solid rgba(255,255,255,0.18); font-size: clamp(14px, 16cqh, 32px); font-weight: 700; }`,
				props: [{ key: "title", label: titleLabel, kind: "text", value: restored || motionLabel }],
			},
		};
	}
	return { ...parked, type: next, content: restored };
}

const ZOOM_DEPTHS = [1, 2, 3, 4, 5, 6] as const;
// The ladder the shared editor already ships (`SPEED_OPTIONS`), plus 1× so the select can
// express "back to normal". It stops at 5×; the free field in `SpeedControl` is what reaches
// `MAX_PLAYBACK_SPEED`.
const SPEED_PRESETS = [1, ...SPEED_OPTIONS.map((option) => option.speed)].sort((a, b) => a - b);

/**
 * Preset select + free numeric field, the speed UX this editor already had translations for
 * (`settings.speed.customPlaybackSpeed` / `maxSpeedError` / `previewFrameSteppingHint`, shipped
 * in all 13 locales) but no longer any control for: the V4 shell replaced the panel that hosted
 * it with a preset-only `<select>` capped at 3×, while the underlying capability goes to
 * `MAX_PLAYBACK_SPEED` (100×). Only the control was missing, so this rewires it rather than
 * adding anything new.
 */
export function SpeedControl({
	region,
	tl,
}: {
	region: { id: string; speed: number };
	tl: Pick<TimelineApi, "updateSpeedValue">;
}) {
	const ts = useScopedT("settings");
	// "" means the field is idle and the select is showing the truth. A non-empty draft is
	// uncommitted text; it's cleared on commit so the placeholder tracks the live speed again.
	const [draft, setDraft] = useState("");

	const commitDraft = () => {
		const result = parseCustomPlaybackSpeedInput(draft);
		if (result.status === "valid") {
			void tl.updateSpeedValue(region.id, result.speed);
		} else if (result.status === "too-fast") {
			toast.error(ts("speed.maxSpeedError", { max: MAX_PLAYBACK_SPEED }));
		}
		// Anything else (empty, unparseable, below the floor) just reverts to the live value
		// rather than guessing at an intent.
		setDraft("");
	};

	// A custom speed matches no preset, so surface it as its own option — otherwise the select
	// would fall back to rendering its first entry and misreport the region.
	const options = SPEED_PRESETS.includes(region.speed)
		? SPEED_PRESETS
		: [...SPEED_PRESETS, region.speed].sort((a, b) => a - b);

	return (
		<>
			{paneRow(
				ts("speed.playbackSpeed"),
				<select
					value={region.speed}
					onChange={(e) => void tl.updateSpeedValue(region.id, Number(e.target.value))}
					className={styles.inspectorSelect}
				>
					{options.map((speed) => (
						<option key={speed} value={speed}>
							{speed}×
						</option>
					))}
				</select>,
			)}
			{paneRow(
				ts("speed.customPlaybackSpeed"),
				<input
					type="text"
					inputMode="decimal"
					placeholder={`${region.speed}×`}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={commitDraft}
					// Enter blurs, and the blur handler commits — one path, so a keyboard commit
					// can't apply the same draft twice.
					onKeyDown={(e) => {
						if (e.key === "Enter") e.currentTarget.blur();
					}}
					className={styles.inspectorInput}
					style={{ width: 84, textAlign: "right" }}
				/>,
			)}
			{/* No hint past 16×. There is nothing for the user to do about it and nothing that
			    changes in what they get: the export renders the true speed either way. The note
			    that used to sit here described the legacy editor's frame-stepped, silent preview,
			    which is not this one. */}
		</>
	);
}

function SelectionPane({ tl, onClose }: { tl: TimelineApi; onClose: () => void }) {
	const ts = useScopedT("settings");
	const tt = useScopedT("timeline");
	const tc = useScopedT("common");
	const te = useScopedT("editor");
	// Read here rather than threading it through: the zoom pane is the only consumer, and the
	// toggle that writes it lives in the timeline toolbar, not on this component's path.
	const autoFocusAll = useEditorSettingsValue((settings) => settings.autoFocusAll);
	// A camera-only take has no cursor telemetry, so its zooms read as manual (see
	// `effectiveZoomFocusMode`), and the focus-mode row is dropped: there is no second mode to
	// pick, and the global toggle above is not even rendered in this mode.
	const cameraOnly = useEditorSettingsValue((settings) => settings.recordingMode === "camera-only");
	// Mise à jour en direct regroupée à une par frame. `updateAnnotationLive` remplace le document
	// dans le store, donc chaque appel fait reconstruire et re-sérialiser toute la scène avant de
	// la pousser au natif : c'est le juste prix une fois par image, mais un `<input type="color">`
	// émet un événement par pixel de glissement et saturait le thread. La référence garde la
	// dernière fonction du store sans recréer le coalesceur, dont l'état en attente doit survivre
	// aux rendus.
	const liveUpdateRef = useRef(tl.updateAnnotationLive);
	liveUpdateRef.current = tl.updateAnnotationLive;
	const liveUpdate = useMemo(
		() =>
			rafCoalesce((id: string, patch: Partial<AxcutAnnotationRegion>) =>
				liveUpdateRef.current(id, patch),
			),
		[],
	);
	/** Fin de geste : on applique la dernière valeur en attente AVANT d'enregistrer, sinon la
	 *  frame en vol serait perdue et le disque garderait l'avant-dernière couleur. */
	const commitAnnotation = () => {
		liveUpdate.flush();
		void tl.commitAnnotationChange();
	};
	const selection = tl.selection;
	if (!selection) return null;

	const deleteAndClose = () => {
		void tl.removeRegion(selection.kind, selection.id);
		onClose();
	};

	if (selection.kind === "zoom") {
		const region = tl.zoomRegions.find((z) => z.id === selection.id);
		if (!region) return null;
		const focusMode = effectiveZoomFocusMode(region, { cameraOnly, autoFocusAll });
		return (
			<div className={styles.inspectorPaneShell}>
				{paneHeader(<ZoomIn size={14} />, tt("labels.zoom"), onClose, tc("actions.close"))}
				<div className={styles.inspectorBody}>
					{paneRow(
						ts("zoom.level"),
						<select
							value={region.depth}
							onChange={(e) =>
								void tl.updateZoomDepth(region.id, Number(e.target.value) as 1 | 2 | 3 | 4 | 5 | 6)
							}
							className={styles.inspectorSelect}
						>
							{ZOOM_DEPTHS.map((d) => (
								<option key={d} value={d}>
									{/* La table, pas une formule : ce libellé annonçait « 2.0× » là où la pastille de la
									    timeline affiche « 1.80× » et où le rendu applique 1.8. */}
									{ZOOM_DEPTH_SCALES[d]}×
								</option>
							))}
						</select>,
					)}
					{paneRow(
						ts("zoom.threeD.title"),
						<select
							value={region.rotationPreset ?? "none"}
							onChange={(e) =>
								void tl.updateZoomRotation(
									region.id,
									// "none" is the absence of a preset, not a fourth preset — the schema field
									// is optional and `migrate.ts` drops it when falsy.
									e.target.value === "none"
										? undefined
										: (e.target.value as "iso" | "left" | "right"),
								)
							}
							className={styles.inspectorSelect}
						>
							<option value="none">{ts("zoom.threeD.none")}</option>
							<option value="iso">{ts("zoom.threeD.preset.iso")}</option>
							<option value="left">{ts("zoom.threeD.preset.left")}</option>
							<option value="right">{ts("zoom.threeD.preset.right")}</option>
						</select>,
					)}
					{cameraOnly
						? null
						: paneRow(
								ts("zoom.focusMode.title"),
								// While the global toggle is on it OVERRIDES every region, so the control shows
								// the effective mode ("auto") and goes read-only rather than lying about a
								// per-region value that currently has no effect. The region's own `focusMode` is
								// never written by the toggle — that is what makes each zoom snap back to its
								// previous value the moment the toggle goes off.
								<select
									value={focusMode}
									disabled={autoFocusAll}
									onChange={(e) =>
										void tl.updateZoomFocusMode(region.id, e.target.value as "manual" | "auto")
									}
									className={styles.inspectorSelect}
								>
									<option value="manual">{ts("zoom.focusMode.manual")}</option>
									<option value="auto">{ts("zoom.focusMode.auto")}</option>
								</select>,
							)}
					{focusMode === "auto" ? (
						// Auto resamples the focus from cursor telemetry every frame, so there is no fixed
						// point to reset and no gimbal on the canvas (ZoomFocusOverlay bows out) — the
						// reset button would be a no-op. When the global toggle is what forced auto, say
						// so, and say where to turn it off.
						<p className={styles.inspectorDesc}>
							{ts(
								autoFocusAll ? "zoom.focusMode.lockedDisclaimer" : "zoom.focusMode.autoDescription",
							)}
						</p>
					) : (
						<button
							type="button"
							onClick={() => {
								tl.updateZoomFocusLive(region.id, { cx: 0.5, cy: 0.5 });
								void tl.commitZoomFocus();
							}}
							className={styles.inspectorSecondaryBtn}
						>
							{te("inspector.resetFocusPoint")}
						</button>
					)}
					<button type="button" onClick={deleteAndClose} className={styles.inspectorDangerBtn}>
						<Trash2 size={14} />
						{ts("zoom.deleteZoom")}
					</button>
				</div>
			</div>
		);
	}

	if (selection.kind === "speed") {
		const region = tl.speedRegions.find((s) => s.id === selection.id);
		if (!region) return null;
		return (
			<div className={styles.inspectorPaneShell}>
				{paneHeader(<ZoomIn size={14} />, tt("labels.speed"), onClose, tc("actions.close"))}
				<div className={styles.inspectorBody}>
					<SpeedControl region={region} tl={tl} />
					<button type="button" onClick={deleteAndClose} className={styles.inspectorDangerBtn}>
						<Trash2 size={14} />
						{ts("speed.deleteRegion")}
					</button>
				</div>
			</div>
		);
	}

	if (selection.kind === "annotation") {
		const region = tl.annotationRegions.find((a) => a.id === selection.id);
		if (!region) return null;
		const hasBackground = hasTextBackground(region.style);
		return (
			<div className={styles.inspectorPaneShell}>
				{paneHeader(
					<FileText size={14} />,
					tt("labels.annotationItem"),
					onClose,
					tc("actions.close"),
				)}
				<div className={styles.inspectorBody}>
					{/* Type switch. Only text annotations could ever be created, so image, arrow and
					    blur were unreachable even though the compositor renders all four and every
					    label here already shipped translated. Converting keeps the span and box, so
					    a mistake costs one more click rather than redrawing the region. */}
					{paneRow(
						ts("annotation.type"),
						<select
							value={region.type}
							onChange={(e) => {
								tl.updateAnnotationLive(
									region.id,
									convertAnnotationKind(
										region,
										e.target.value as AnnotationKind,
										te("motion.label"),
										te("motion.title"),
									),
								);
								void tl.commitAnnotationChange();
							}}
							className={styles.inspectorSelect}
						>
							<option value="text">{ts("annotation.typeText")}</option>
							<option value="image">{ts("annotation.typeImage")}</option>
							<option value="figure">{ts("annotation.typeArrow")}</option>
							<option value="blur">{ts("annotation.typeBlur")}</option>
							<option value="motion-graphic">{te("motion.label")}</option>
						</select>,
					)}
					{region.type === "motion-graphic"
						? (() => {
								const mg = region.motionGraphicData ?? {
									title: region.content || te("motion.label"),
									html: "",
									css: "",
									props: [],
								};
								const patchMg = (nextMg: typeof mg, commit = false) => {
									tl.updateAnnotationLive(region.id, {
										content: nextMg.title,
										motionGraphicData: nextMg,
									});
									if (commit) void tl.commitAnnotationChange();
								};
								const updatePropValue = (
									key: string,
									value: MotionGraphicPropDef["value"],
									commit = false,
								) => {
									const nextProps = mg.props.map((p) => (p.key === key ? { ...p, value } : p));
									patchMg({ ...mg, props: nextProps }, commit);
								};
								return (
									<div className={styles.inspectorSection}>
										{paneRow(
											te("motion.title"),
											<input
												type="text"
												value={mg.title}
												onChange={(e) => patchMg({ ...mg, title: e.target.value })}
												onBlur={commitAnnotation}
												className={styles.inspectorSelect}
											/>,
										)}
										{mg.props.map((prop) => {
											if (prop.kind === "color") {
												return paneRow(
													prop.label,
													<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
														<input
															type="color"
															value={String(prop.value)}
															onChange={(e) => updatePropValue(prop.key, e.target.value, true)}
															style={{ width: 26, height: 22, padding: 0, border: 0 }}
														/>
														<input
															type="text"
															value={String(prop.value)}
															onChange={(e) => updatePropValue(prop.key, e.target.value)}
															onBlur={commitAnnotation}
															className={styles.inspectorSelect}
															style={{ width: 84 }}
														/>
													</div>,
												);
											}
											if (prop.kind === "number") {
												return paneRow(
													prop.label,
													<input
														type="range"
														min={prop.min ?? 0}
														max={prop.max ?? 100}
														step={prop.step ?? 1}
														value={Number(prop.value)}
														onChange={(e) =>
															updatePropValue(prop.key, Number(e.target.value), true)
														}
													/>,
												);
											}
											if (prop.kind === "boolean") {
												return paneRow(
													prop.label,
													<input
														type="checkbox"
														checked={Boolean(prop.value)}
														onChange={(e) => updatePropValue(prop.key, e.target.checked, true)}
													/>,
												);
											}
											return (
												<div key={prop.key} className={styles.inspectorCard}>
													<span className={styles.inspectorRowLabel}>{prop.label}</span>
													<input
														type="text"
														value={String(prop.value)}
														onChange={(e) => updatePropValue(prop.key, e.target.value)}
														onBlur={commitAnnotation}
														className={styles.inspectorSelect}
														style={{ width: "100%" }}
													/>
												</div>
											);
										})}
										<details className={styles.inspectorCard}>
											<summary className={styles.inspectorRowLabel} style={{ cursor: "pointer" }}>
												{te("motion.content")}
											</summary>
											<textarea
												value={mg.html ?? ""}
												onChange={(e) => patchMg({ ...mg, html: e.target.value })}
												onBlur={commitAnnotation}
												rows={5}
												spellCheck={false}
												className={styles.inspectorTextarea}
												style={{ fontFamily: "var(--font-mono)", fontSize: 11, marginTop: 6 }}
											/>
										</details>
										<details className={styles.inspectorCard}>
											<summary className={styles.inspectorRowLabel} style={{ cursor: "pointer" }}>
												{te("motion.style")}
											</summary>
											<textarea
												value={mg.css ?? ""}
												onChange={(e) => patchMg({ ...mg, css: e.target.value })}
												onBlur={commitAnnotation}
												rows={5}
												spellCheck={false}
												className={styles.inspectorTextarea}
												style={{ fontFamily: "var(--font-mono)", fontSize: 11, marginTop: 6 }}
											/>
										</details>
									</div>
								);
							})()
						: null}
					{region.type === "text" ? (
						<div className={styles.inspectorCard}>
							<span className={styles.inspectorRowLabel}>{ts("annotation.textContent")}</span>
							<textarea
								value={region.content ?? ""}
								placeholder={ts("annotation.textPlaceholder")}
								onChange={(e) => tl.updateAnnotationLive(region.id, { content: e.target.value })}
								onBlur={commitAnnotation}
								rows={2}
								className={styles.inspectorTextarea}
							/>
						</div>
					) : null}
					{region.type === "image" ? (
						<div className={styles.inspectorSection}>
							{/* Read as a data URL, which is what the renderer expects: `content` holds
							    "Separate storage for image data URL" (types.ts) and both the preview
							    overlay and the compositor read it from there. */}
							<label className={styles.inspectorSecondaryBtn} htmlFor={`ann-img-${region.id}`}>
								{ts("annotation.uploadImage")}
							</label>
							<input
								id={`ann-img-${region.id}`}
								type="file"
								accept="image/jpeg,image/png,image/gif,image/webp"
								style={{ display: "none" }}
								onChange={(e) => {
									const file = e.target.files?.[0];
									if (!file) return;
									if (!/^image\/(jpeg|png|gif|webp)$/.test(file.type)) {
										toast.error(ts("annotation.imageFormatsOnly"));
										return;
									}
									const reader = new FileReader();
									reader.onload = () => {
										tl.updateAnnotationLive(region.id, { content: String(reader.result) });
										void tl.commitAnnotationChange();
										toast.success(ts("annotation.imageUploadSuccess"));
									};
									reader.readAsDataURL(file);
								}}
							/>
							<span className={styles.inspectorDesc}>{ts("annotation.supportedFormats")}</span>
						</div>
					) : null}
					{region.type === "figure" ? (
						<>
							{paneRow(
								ts("annotation.arrowDirection"),
								<select
									value={region.figureData?.arrowDirection ?? "right"}
									onChange={(e) => {
										tl.updateAnnotationLive(region.id, {
											figureData: {
												...(region.figureData ?? { color: "#7366FF", strokeWidth: 4 }),
												arrowDirection: e.target.value as ArrowDirectionKind,
											},
										});
										void tl.commitAnnotationChange();
									}}
									className={styles.inspectorSelect}
								>
									{ARROW_DIRECTIONS.map((d) => (
										<option key={d} value={d}>
											{d}
										</option>
									))}
								</select>,
							)}
							{paneRow(
								ts("annotation.arrowColor"),
								<ColorField
									label={ts("annotation.arrowColor")}
									value={region.figureData?.color ?? "#7366FF"}
									onChange={(next) =>
										liveUpdate(region.id, {
											figureData: {
												...(region.figureData ?? { arrowDirection: "right", strokeWidth: 4 }),
												color: next,
											},
										})
									}
									onCommit={commitAnnotation}
								/>,
							)}
							<SliderCell
								label={ts("annotation.strokeWidth", {
									width: region.figureData?.strokeWidth ?? 4,
								})}
								value={region.figureData?.strokeWidth ?? 4}
								min={1}
								max={20}
								onChange={(next) =>
									tl.updateAnnotationLive(region.id, {
										figureData: {
											...(region.figureData ?? { arrowDirection: "right", color: "#7366FF" }),
											strokeWidth: next,
										},
									})
								}
								onCommit={() => void tl.commitAnnotationChange()}
								// Le libellé i18n interpole déjà « : 11px » ; sans ça on lisait « 11px11 ».
								showValue={false}
							/>
						</>
					) : null}
					{region.type === "blur" ? (
						<>
							{paneRow(
								ts("annotation.blurType"),
								<select
									value={region.blurData?.type ?? "mosaic"}
									onChange={(e) => {
										tl.updateAnnotationLive(region.id, {
											blurData: {
												...(region.blurData ?? BLUR_DEFAULTS),
												type: e.target.value as "blur" | "mosaic",
											},
										});
										void tl.commitAnnotationChange();
									}}
									className={styles.inspectorSelect}
								>
									<option value="blur">{ts("annotation.blurTypeBlur")}</option>
									<option value="mosaic">{ts("annotation.blurTypeMosaic")}</option>
								</select>,
							)}
							{paneRow(
								ts("annotation.blurShape"),
								<select
									value={region.blurData?.shape ?? "rectangle"}
									onChange={(e) => {
										tl.updateAnnotationLive(region.id, {
											blurData: {
												...(region.blurData ?? BLUR_DEFAULTS),
												shape: e.target.value as "rectangle" | "oval" | "freehand",
											},
										});
										void tl.commitAnnotationChange();
									}}
									className={styles.inspectorSelect}
								>
									<option value="rectangle">{ts("annotation.blurShapeRectangle")}</option>
									<option value="oval">{ts("annotation.blurShapeOval")}</option>
									{/* Le tracé libre n'est plus proposé à la création : sa saisie était cassée et
									    le rendu ne couvrait que la boîte englobante. Un outil de confidentialité
									    à moitié fiable vaut moins que pas d'outil, parce qu'on lui fait confiance.
									    L'option reste visible pour une annotation qui l'utilise déjà, avec la
									    phrase qui dit ce que le rendu en fait — plutôt que de la faire disparaître
									    d'un projet existant. */}
									{region.blurData?.shape === "freehand" ? (
										<option value="freehand">{ts("annotation.blurShapeFreehand")}</option>
									) : null}
								</select>,
							)}
							{region.blurData?.shape === "freehand" ? (
								// Say it rather than let the user discover it: the compositor masks the
								// bounding box for a freehand shape, deliberately over-covering instead
								// of leaving anything the user marked private visible in the export.
								<p className={styles.inspectorDesc}>{te("inspector.freehandRendersAsBox")}</p>
							) : null}
						</>
					) : null}
					{region.type === "text"
						? paneRow(
								ts("annotation.size"),
								<input
									type="number"
									min={8}
									max={200}
									step={1}
									// Le nombre saisi vaut « pixels à 1080 » (cf. annotationScale.ts) : preview et
									// rendu le multiplient tous deux par la hauteur de leur boîte, donc ce champ
									// veut dire la même chose des deux côtés.
									value={region.style?.fontSize ?? 32}
									onChange={(e) =>
										tl.updateAnnotationLive(region.id, {
											style: { ...region.style, fontSize: Number(e.target.value) },
										})
									}
									onBlur={commitAnnotation}
									className={styles.inspectorInput}
									style={{ width: 84, textAlign: "right" }}
								/>,
							)
						: null}
					{region.type === "text"
						? paneRow(
								ts("annotation.background"),
								<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
									{/* La pastille montre la couleur mémorisée même fond éteint : c'est celle que
									    le rallumage rendra, et un noir affiché à la place mentirait. Choisir une
									    couleur allume le fond, sinon le sélecteur n'aurait aucun effet visible. */}
									<ColorField
										label={ts("annotation.background")}
										value={textBackgroundColor(region.style)}
										onChange={(next) =>
											liveUpdate(region.id, {
												style: setTextBackgroundColor(region.style, next),
											})
										}
										onCommit={commitAnnotation}
									/>
									{/* Une bascule plutôt qu'un bouton « effacer » : avoir un fond ou non est un
									    état, pas une action. La pilule des panneaux, pas une case système. */}
									<Toggle
										checked={hasBackground}
										onChange={(next) => {
											tl.updateAnnotationLive(region.id, {
												style: toggleTextBackground(region.style, next),
											});
											void tl.commitAnnotationChange();
										}}
									/>
								</div>,
							)
						: null}
					{region.type === "text"
						? paneRow(
								ts("textAnimation.title"),
								// Les sept animations existaient : nommées dans le schéma, traduites dans les
								// treize langues, transportées jusqu'au compositeur — et injouables, faute de
								// ce sélecteur.
								<select
									aria-label={ts("textAnimation.selectAnimation")}
									value={region.style?.textAnimation ?? "none"}
									onChange={(e) => {
										tl.updateAnnotationLive(region.id, {
											style: {
												...region.style,
												textAnimation: e.target.value as AnnotationTextAnimation,
											},
										});
										void tl.commitAnnotationChange();
									}}
									className={styles.inspectorSelect}
								>
									{TEXT_ANIMATION_VALUES.map((value) => (
										<option key={value} value={value}>
											{ts(`textAnimation.${value === "slide-left" ? "slideLeft" : value}`)}
										</option>
									))}
								</select>,
							)
						: null}
					{region.type === "text"
						? paneRow(
								ts("annotation.color"),
								<ColorField
									label={ts("annotation.color")}
									value={region.style?.color ?? "#ffffff"}
									onChange={(next) =>
										liveUpdate(region.id, {
											style: { ...region.style, color: next },
										})
									}
									onCommit={commitAnnotation}
								/>,
							)
						: null}
					<button type="button" onClick={deleteAndClose} className={styles.inspectorDangerBtn}>
						<Trash2 size={14} />
						{ts("annotation.deleteAnnotation")}
					</button>
				</div>
			</div>
		);
	}

	if (selection.kind === "tilt3d") {
		const region = tl.tilt3DRegions.find((r) => r.id === selection.id);
		if (!region) return null;
		return (
			<div className={styles.inspectorPaneShell}>
				{paneHeader(<Box size={14} />, ts("tilt3d.title"), onClose, tc("actions.close"))}
				<div className={styles.inspectorBody}>
					<Tilt3DEditor
						config={{
							preset: region.preset,
							rotationX: region.rotationX,
							rotationY: region.rotationY,
							rotationZ: region.rotationZ,
							scale: region.scale ?? 1,
							translateX: region.translateX ?? 0,
							translateY: region.translateY ?? 0,
						}}
						onChangeLive={(patch) => tl.updateTilt3DLive(region.id, patch)}
						onCommit={(patch) => {
							if (patch) void tl.updateTilt3D(region.id, patch);
							else void tl.commitTilt3D();
						}}
					/>
					<button type="button" onClick={deleteAndClose} className={styles.inspectorDangerBtn}>
						<Trash2 size={14} />
						{te("inspector.deleteRegion")}
					</button>
				</div>
			</div>
		);
	}

	if (selection.kind === "mosaic") {
		const region = tl.mosaicRegions.find((r) => r.id === selection.id);
		if (!region) return null;
		return (
			<div className={styles.inspectorPaneShell}>
				{paneHeader(<Grid3x3 size={14} />, ts("mosaic.title"), onClose, tc("actions.close"))}
				<div className={styles.inspectorBody}>
					<MosaicEditor
						config={{
							x: region.x,
							y: region.y,
							width: region.width,
							height: region.height,
							style: region.style,
							shape: region.shape,
							intensity: region.intensity,
							borderRadius: region.borderRadius,
							color: region.color,
							followZoom: region.followZoom ?? true,
						}}
						onChangeLive={(patch) => tl.updateMosaicLive(region.id, patch)}
						onCommit={(patch) => {
							if (patch) void tl.updateMosaic(region.id, patch);
							else void tl.commitMosaic();
						}}
					/>
					<button type="button" onClick={deleteAndClose} className={styles.inspectorDangerBtn}>
						<Trash2 size={14} />
						{te("inspector.deleteRegion")}
					</button>
				</div>
			</div>
		);
	}

	if (selection.kind === "cameraFullscreen") {
		const region = tl.cameraFullscreenRegions.find((c) => c.id === selection.id);
		if (!region) return null;
		return (
			<div className={styles.inspectorPaneShell}>
				{paneHeader(
					<Maximize2 size={14} />,
					tt("labels.cameraFullscreen"),
					onClose,
					tc("actions.close"),
				)}
				<div className={styles.inspectorBody}>
					<p className={styles.inspectorDesc}>{te("inspector.cameraFullscreenDescription")}</p>
					<button type="button" onClick={deleteAndClose} className={styles.inspectorDangerBtn}>
						<Trash2 size={14} />
						{te("inspector.deleteRegion")}
					</button>
				</div>
			</div>
		);
	}

	// trim — a trim ventilated across a clip boundary is 2+ DSL rows that render
	// as one coalesced pill (see V4Timeline's trimPills), so the DURATION shown has to be
	// the group's, not the clicked row's. Deleting no longer needs the same expansion here:
	// `removeRegion` drops the whole pill for every kind (`dropTrimPillsByIds`), which is
	// what this pane used to have to arrange for itself.
	const trimGroup = coalescedTrimGroups(tl.trimRanges, tl.clips).find((g) =>
		g.ids.includes(selection.id),
	);
	if (!trimGroup) return null;
	const durationSec = Math.max(0, trimGroup.end - trimGroup.start);
	const deleteTrimGroup = () => {
		void tl.removeRegion("trim", selection.id);
		onClose();
	};
	return (
		<div className={styles.inspectorPaneShell}>
			{paneHeader(<Scissors size={14} />, tt("labels.trim"), onClose, tc("actions.close"))}
			<div className={styles.inspectorBody}>
				<p className={styles.inspectorDesc}>
					{te("inspector.trimHiddenDuration", { duration: durationSec.toFixed(1) })}
				</p>
				<button type="button" onClick={deleteTrimGroup} className={styles.inspectorDangerBtn}>
					<Trash2 size={14} />
					{te("inspector.restoreDeleteTrim")}
				</button>
			</div>
		</div>
	);
}

const ZERO_SNAP_THRESHOLD = 2;
const snapNearZero = (val: number) => (Math.abs(val) <= ZERO_SNAP_THRESHOLD ? 0 : val);

function Tilt3DEditor({
	config,
	onChangeLive,
	onCommit,
}: {
	config: Tilt3DConfig;
	onChangeLive: (patch: Partial<Tilt3DConfig>) => void;
	onCommit: (patch?: Partial<Tilt3DConfig>) => void;
}) {
	const ts = useScopedT("settings");
	return (
		<>
			<div className={styles.inspectorSection}>
				<span className={styles.inspectorSectionLabel}>{ts("tilt3d.direction")}</span>
				<div className={styles.inspectorSegGrid}>
					{TILT_3D_PRESET_ORDER.map((presetId) => {
						const active = config.preset === presetId;
						return (
							<button
								key={presetId}
								type="button"
								aria-pressed={active}
								data-active={active ? "true" : "false"}
								onClick={() =>
									onCommit({
										preset: presetId,
										...TILT_3D_PRESETS[presetId],
									})
								}
								className={styles.inspectorSegBtn}
							>
								{ts(`tilt3d.presets.${presetId}`)}
							</button>
						);
					})}
					<button
						type="button"
						onClick={() => onCommit({ ...ZERO_TILT_3D_CONFIG })}
						title={ts("tilt3d.reset")}
						className={styles.inspectorSegBtn}
					>
						<RotateCcw size={12} />
						{ts("tilt3d.reset")}
					</button>
				</div>
			</div>
			<SliderCell
				label={ts("tilt3d.scale")}
				value={config.scale ?? 1}
				min={TILT_3D_SCALE_BOUNDS.min}
				max={TILT_3D_SCALE_BOUNDS.max}
				step={0.05}
				decimals={2}
				suffix="×"
				onChange={(val) => onChangeLive({ scale: val })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("tilt3d.rotationY")}
				value={config.rotationY}
				min={TILT_3D_ANGLE_BOUNDS.rotationY.min}
				max={TILT_3D_ANGLE_BOUNDS.rotationY.max}
				step={1}
				suffix="°"
				onChange={(val) => onChangeLive({ preset: "custom", rotationY: snapNearZero(val) })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("tilt3d.rotationX")}
				value={config.rotationX}
				min={TILT_3D_ANGLE_BOUNDS.rotationX.min}
				max={TILT_3D_ANGLE_BOUNDS.rotationX.max}
				step={1}
				suffix="°"
				onChange={(val) => onChangeLive({ preset: "custom", rotationX: snapNearZero(val) })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("tilt3d.rotationZ")}
				value={config.rotationZ}
				min={TILT_3D_ANGLE_BOUNDS.rotationZ.min}
				max={TILT_3D_ANGLE_BOUNDS.rotationZ.max}
				step={1}
				suffix="°"
				onChange={(val) => onChangeLive({ preset: "custom", rotationZ: snapNearZero(val) })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("tilt3d.translateX")}
				value={config.translateX ?? 0}
				min={TILT_3D_TRANSLATE_BOUNDS.min}
				max={TILT_3D_TRANSLATE_BOUNDS.max}
				step={1}
				suffix="%"
				onChange={(val) => onChangeLive({ translateX: snapNearZero(val) })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("tilt3d.translateY")}
				value={config.translateY ?? 0}
				min={TILT_3D_TRANSLATE_BOUNDS.min}
				max={TILT_3D_TRANSLATE_BOUNDS.max}
				step={1}
				suffix="%"
				onChange={(val) => onChangeLive({ translateY: snapNearZero(val) })}
				onCommit={() => onCommit()}
			/>
		</>
	);
}

function Tilt3DFacetPane({ tl }: { tl: TimelineApi }) {
	const ts = useScopedT("settings");
	const { settings, setLive, commit, set } = useEditorSettings();
	const currentConfig = settings.defaultTilt3D;
	return (
		<div className={styles.inspectorPaneShell}>
			<header className={`${styles.inspectorHeader} ${styles.inspectorHeaderWithCollapse}`}>
				<span className={styles.inspectorHeaderIcon}>
					<Box size={14} />
				</span>
				<h2 className={styles.inspectorHeaderTitle}>{ts("tilt3d.title")}</h2>
			</header>
			<div className={styles.inspectorBody}>
				<p className={styles.inspectorDesc}>{ts("tilt3d.description")}</p>
				<Tilt3DEditor
					config={currentConfig}
					onChangeLive={(patch) => setLive({ defaultTilt3D: { ...currentConfig, ...patch } })}
					onCommit={(patch) => {
						if (patch) void set({ defaultTilt3D: { ...currentConfig, ...patch } });
						else void commit();
					}}
				/>
				<button
					type="button"
					onClick={() => void tl.addTilt3D(undefined, undefined, currentConfig)}
					disabled={!tl.hasDoc || tl.clips.length === 0}
					className={styles.inspectorPrimaryBtn}
				>
					<Plus size={14} />
					{ts("tilt3d.addAtPlayhead")}
				</button>
			</div>
		</div>
	);
}

function VisualFacetPane({
	initialTab,
	canCrop,
	onCrop,
}: {
	initialTab: VisualSubTab;
	canCrop: boolean;
	onCrop?: () => void;
}) {
	const ts = useScopedT("settings");
	const [subTab, setSubTab] = useState<VisualSubTab>(initialTab);

	return (
		<div className={styles.inspectorPaneShell}>
			<header className={`${styles.inspectorHeader} ${styles.inspectorHeaderWithCollapse}`}>
				<span className={styles.inspectorHeaderIcon}>
					<SlidersHorizontal size={14} />
				</span>
				<h2 className={styles.inspectorHeaderTitle}>{ts("effects.title")}</h2>
			</header>
			<div className={styles.inspectorSubHeader}>
				<PreviewToolbar
					variant="inspector"
					canCrop={canCrop}
					onCrop={onCrop ?? (() => undefined)}
				/>
				<div className={styles.inspectorSubTabs} role="tablist" aria-label={ts("effects.title")}>
					<button
						type="button"
						role="tab"
						aria-selected={subTab === "appearance"}
						className={`${styles.inspectorSubTab}${
							subTab === "appearance" ? ` ${styles.inspectorSubTabActive}` : ""
						}`}
						onClick={() => setSubTab("appearance")}
					>
						{ts("effects.title")}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={subTab === "layout"}
						className={`${styles.inspectorSubTab}${
							subTab === "layout" ? ` ${styles.inspectorSubTabActive}` : ""
						}`}
						onClick={() => setSubTab("layout")}
					>
						{ts("layout.title")}
					</button>
				</div>
			</div>
			<div className={styles.inspectorEmbeddedPane}>
				{subTab === "layout" ? <LayoutPane /> : <VideoAppearancePane />}
			</div>
		</div>
	);
}

function MotionFacetPane({
	initialTab,
	isCameraOnly,
	tl,
}: {
	initialTab: MotionSubTab;
	isCameraOnly: boolean;
	tl: TimelineApi;
}) {
	const ts = useScopedT("settings");
	const [subTab, setSubTab] = useState<MotionSubTab>(
		isCameraOnly && initialTab === "cursor" ? "animation" : initialTab,
	);
	const effectiveTab: MotionSubTab = isCameraOnly && subTab === "cursor" ? "animation" : subTab;

	const tabs: Array<{ id: MotionSubTab; label: string }> = [
		{ id: "animation", label: ts("animation.title") },
		...(isCameraOnly ? [] : [{ id: "cursor" as const, label: ts("cursor.title") }]),
		{ id: "tilt3d", label: ts("tilt3d.title") },
		{ id: "mosaic", label: ts("mosaic.title") },
	];

	return (
		<div className={styles.inspectorPaneShell}>
			<header className={`${styles.inspectorHeader} ${styles.inspectorHeaderWithCollapse}`}>
				<span className={styles.inspectorHeaderIcon}>
					<Activity size={14} />
				</span>
				<h2 className={styles.inspectorHeaderTitle}>{ts("animation.title")}</h2>
			</header>
			<div className={styles.inspectorSubHeader}>
				<div className={styles.inspectorSubTabs} role="tablist" aria-label={ts("animation.title")}>
					{tabs.map((tab) => (
						<button
							key={tab.id}
							type="button"
							role="tab"
							aria-selected={effectiveTab === tab.id}
							className={`${styles.inspectorSubTab}${
								effectiveTab === tab.id ? ` ${styles.inspectorSubTabActive}` : ""
							}`}
							onClick={() => setSubTab(tab.id)}
						>
							{tab.label}
						</button>
					))}
				</div>
			</div>
			<div className={styles.inspectorEmbeddedPane}>
				{effectiveTab === "cursor" ? (
					<CursorPane />
				) : effectiveTab === "tilt3d" ? (
					<Tilt3DFacetPane tl={tl} />
				) : effectiveTab === "mosaic" ? (
					<MosaicFacetPane tl={tl} />
				) : (
					<AnimationPane />
				)}
			</div>
		</div>
	);
}

function FacetBody({
	facet,
	rawFacet,
	isCameraOnly,
	canCrop,
	onCrop,
	onCollapse,
	transcriptProps,
	tl,
}: {
	facet: Facet;
	rawFacet: Facet;
	isCameraOnly: boolean;
	canCrop: boolean;
	onCrop?: () => void;
	onCollapse: () => void;
	transcriptProps: TranscriptProps;
	tl: TimelineApi;
}) {
	const te = useScopedT("editor");
	const collapse = (
		<button
			type="button"
			title={te("inspector.collapseInspector")}
			aria-label={te("inspector.collapseInspector")}
			onClick={onCollapse}
			className={styles.inspectorCollapseBtn}
		>
			<ChevronRight size={15} />
		</button>
	);

	if (facet === "effects") {
		return wrap(
			collapse,
			<VisualFacetPane
				initialTab={rawFacet === "layout" ? "layout" : "appearance"}
				canCrop={canCrop}
				onCrop={onCrop}
			/>,
		);
	}
	if (facet === "portrait") return wrap(collapse, <PortraitPane />);
	if (facet === "animation") {
		const initialMotionTab: MotionSubTab =
			rawFacet === "cursor" || rawFacet === "tilt3d" || rawFacet === "mosaic"
				? rawFacet
				: "animation";
		return wrap(
			collapse,
			<MotionFacetPane initialTab={initialMotionTab} isCameraOnly={isCameraOnly} tl={tl} />,
		);
	}
	if (facet === "transcript") return wrap(collapse, <TranscriptPane {...transcriptProps} />);
	return wrap(collapse, <CaptionsPane />);
}

function wrap(collapse: React.ReactNode, body: React.ReactNode) {
	return (
		<div className={styles.inspectorPaneShell}>
			{collapse}
			{body}
		</div>
	);
}

function MosaicEditor({
	config,
	onChangeLive,
	onCommit,
}: {
	config: MosaicConfig;
	onChangeLive: (patch: Partial<MosaicConfig>) => void;
	onCommit: (patch?: Partial<MosaicConfig>) => void;
}) {
	const ts = useScopedT("settings");

	return (
		<>
			<div className={styles.inspectorSection}>
				<span className={styles.inspectorSectionLabel}>{ts("mosaic.style")}</span>
				<div className={styles.inspectorSegGrid}>
					{MOSAIC_STYLES.map((styleId) => {
						const active = config.style === styleId;
						return (
							<button
								key={styleId}
								type="button"
								aria-pressed={active}
								data-active={active ? "true" : "false"}
								onClick={() => onCommit({ style: styleId })}
								className={styles.inspectorSegBtn}
							>
								{ts(`mosaic.styles.${styleId}`)}
							</button>
						);
					})}
				</div>
			</div>

			<div className={styles.inspectorSection}>
				<span className={styles.inspectorSectionLabel}>{ts("mosaic.shape")}</span>
				<div className={styles.inspectorSegGrid}>
					{MOSAIC_SHAPES.map((shapeId) => {
						const active = config.shape === shapeId;
						return (
							<button
								key={shapeId}
								type="button"
								aria-pressed={active}
								data-active={active ? "true" : "false"}
								onClick={() => onCommit({ shape: shapeId })}
								className={styles.inspectorSegBtn}
							>
								{ts(`mosaic.shapes.${shapeId}`)}
							</button>
						);
					})}
				</div>
			</div>

			{paneRow(
				ts("mosaic.followZoom"),
				<Toggle
					checked={config.followZoom !== false}
					onChange={(checked) => onCommit({ followZoom: checked })}
				/>,
			)}

			{config.style !== "solid" ? (
				<SliderCell
					label={config.style === "pixelate" ? ts("mosaic.blockSize") : ts("mosaic.blurRadius")}
					value={config.intensity}
					min={MOSAIC_INTENSITY_BOUNDS.min}
					max={MOSAIC_INTENSITY_BOUNDS.max}
					step={1}
					suffix="px"
					onChange={(value) => onChangeLive({ intensity: value })}
					onCommit={() => onCommit()}
				/>
			) : (
				paneRow(
					ts("mosaic.color"),
					<ColorField
						label={ts("mosaic.color")}
						value={config.color}
						onChange={(color) => onChangeLive({ color })}
						onCommit={() => onCommit()}
					/>,
				)
			)}

			{config.shape === "rounded" ? (
				<SliderCell
					label={ts("mosaic.borderRadius")}
					value={config.borderRadius}
					min={MOSAIC_BORDER_RADIUS_BOUNDS.min}
					max={MOSAIC_BORDER_RADIUS_BOUNDS.max}
					step={1}
					suffix="px"
					onChange={(value) => onChangeLive({ borderRadius: value })}
					onCommit={() => onCommit()}
				/>
			) : null}

			<SliderCell
				label={ts("mosaic.width")}
				value={config.width}
				min={MOSAIC_MIN_SIZE_PCT}
				max={100}
				step={0.5}
				decimals={0}
				suffix="%"
				onChange={(value) => onChangeLive({ width: value })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("mosaic.height")}
				value={config.height}
				min={MOSAIC_MIN_SIZE_PCT}
				max={100}
				step={0.5}
				decimals={0}
				suffix="%"
				onChange={(value) => onChangeLive({ height: value })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("mosaic.positionX")}
				value={config.x}
				min={0}
				max={Math.max(0, Math.round((100 - config.width) * 10) / 10)}
				step={0.5}
				decimals={0}
				suffix="%"
				onChange={(value) => onChangeLive({ x: value })}
				onCommit={() => onCommit()}
			/>
			<SliderCell
				label={ts("mosaic.positionY")}
				value={config.y}
				min={0}
				max={Math.max(0, Math.round((100 - config.height) * 10) / 10)}
				step={0.5}
				decimals={0}
				suffix="%"
				onChange={(value) => onChangeLive({ y: value })}
				onCommit={() => onCommit()}
			/>
		</>
	);
}

function MosaicStylePreviewSwatch({ styleId }: { styleId: MosaicStyle }) {
	if (styleId === "pixelate") {
		return (
			<div
				style={{
					width: 32,
					height: 22,
					borderRadius: 5,
					backgroundImage:
						"repeating-conic-gradient(rgba(245, 158, 11, 0.55) 0% 25%, rgba(255, 255, 255, 0.16) 0% 50%)",
					backgroundSize: "8px 8px",
					border: "1px solid rgba(245, 158, 11, 0.45)",
					flexShrink: 0,
				}}
			/>
		);
	}
	if (styleId === "blur") {
		return (
			<div
				style={{
					width: 32,
					height: 22,
					borderRadius: 5,
					background:
						"radial-gradient(circle at 30% 40%, rgba(245, 158, 11, 0.5), rgba(56, 189, 248, 0.25))",
					filter: "blur(0.5px)",
					border: "1px solid rgba(255, 255, 255, 0.22)",
					flexShrink: 0,
				}}
			/>
		);
	}
	return (
		<div
			style={{
				width: 32,
				height: 22,
				borderRadius: 5,
				background: "#111827",
				border: "1px solid rgba(255, 255, 255, 0.22)",
				flexShrink: 0,
			}}
		/>
	);
}

function MosaicFacetPane({ tl }: { tl: TimelineApi }) {
	const ts = useScopedT("settings");

	return (
		<div className={styles.inspectorPaneShell}>
			<header className={`${styles.inspectorHeader} ${styles.inspectorHeaderWithCollapse}`}>
				<span className={styles.inspectorHeaderIcon}>
					<Grid3x3 size={14} />
				</span>
				<h2 className={styles.inspectorHeaderTitle}>{ts("mosaic.title")}</h2>
			</header>
			<div className={styles.inspectorBody}>
				<p className={styles.inspectorDesc}>{ts("mosaic.description")}</p>

				<div className={styles.inspectorSection}>
					{MOSAIC_STYLES.map((styleId) => (
						<div
							key={styleId}
							draggable
							onDragStart={(e) => {
								e.dataTransfer.setData(MOSAIC_DRAG_MIME, styleId);
								e.dataTransfer.effectAllowed = "copy";
							}}
							onClick={() => void tl.addMosaic(undefined, undefined, { style: styleId })}
							className={styles.mosaicStyleCard}
						>
							<GripVertical size={13} style={{ color: "var(--muted)", flexShrink: 0 }} />
							<MosaicStylePreviewSwatch styleId={styleId} />
							<div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
								<span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--fg)" }}>
									{ts(`mosaic.styles.${styleId}`)}
								</span>
								<span style={{ fontSize: 11, color: "var(--muted)" }}>{ts("mosaic.dragHint")}</span>
							</div>
						</div>
					))}
				</div>

				<button
					type="button"
					onClick={() => void tl.addMosaic()}
					disabled={!tl.hasDoc || tl.clips.length === 0}
					className={styles.inspectorPrimaryBtn}
				>
					<Plus size={14} />
					{ts("mosaic.addAtPlayhead")}
				</button>
			</div>
		</div>
	);
}
