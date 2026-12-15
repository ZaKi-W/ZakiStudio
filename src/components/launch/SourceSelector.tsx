import { X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { Button } from "../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import styles from "./SourceSelector.module.css";

interface DesktopSource {
	id: string;
	name: string;
	thumbnail: string | null;
	display_id: string;
	appIcon: string | null;
}

export function SourceSelector() {
	const t = useScopedT("launch");
	const tc = useScopedT("common");
	const td = useScopedT("dialogs");
	const preferredSourceKind = new URLSearchParams(window.location.search).get(
		"preferredSourceKind",
	);
	const lockedKind: "screen" | "window" | null =
		preferredSourceKind === "screen" || preferredSourceKind === "window"
			? preferredSourceKind
			: null;
	const [sources, setSources] = useState<DesktopSource[]>([]);
	const [selectedSource, setSelectedSource] = useState<DesktopSource | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadFailed, setLoadFailed] = useState(false);

	const fetchSources = useCallback(async () => {
		setLoading(true);
		setLoadFailed(false);
		try {
			const requestedTypes: Array<"screen" | "window"> = lockedKind
				? [lockedKind]
				: ["screen", "window"];
			const rawSources = await window.electronAPI.getSources({
				types: requestedTypes,
				thumbnailSize: { width: 320, height: 180 },
				fetchWindowIcons: requestedTypes.includes("window"),
			});
			setSources(
				rawSources.map((source) => ({
					id: source.id,
					name:
						source.id.startsWith("window:") && source.name.includes(" — ")
							? source.name.split(" — ")[1] || source.name
							: source.name,
					thumbnail: source.thumbnail,
					display_id: source.display_id,
					appIcon: source.appIcon,
				})),
			);
			setSelectedSource((current) =>
				current && rawSources.some((source) => source.id === current.id) ? current : null,
			);
		} catch (error) {
			console.error("Error loading sources:", error);
			setSources([]);
			setSelectedSource(null);
			setLoadFailed(true);
		} finally {
			setLoading(false);
		}
	}, [lockedKind]);

	useEffect(() => {
		void fetchSources();
	}, [fetchSources]);

	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				window.close();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, []);

	const handleClose = () => window.close();
	const handleOpenSettings = () => {
		void window.electronAPI?.openScreenRecordingSettings?.();
	};

	const screenSources = sources.filter((s) => s.id.startsWith("screen:"));
	const windowSources = sources.filter((s) => s.id.startsWith("window:"));
	const hasNoSources = !loading && sources.length === 0;

	const handleSourceSelect = (source: DesktopSource) => setSelectedSource(source);
	const handleShare = async () => {
		if (selectedSource) await window.electronAPI.selectSource(selectedSource);
	};

	if (loading) {
		return (
			<div
				className={`relative h-full flex items-center justify-center ${styles.glassContainer} ${styles.dragRegion}`}
				style={{ minHeight: "100vh" }}
			>
				<button
					type="button"
					data-testid="source-selector-close-button"
					aria-label={tc("actions.close")}
					title={tc("actions.close")}
					onClick={handleClose}
					className={`absolute top-3 right-3 ${styles.closeBtn}`}
				>
					<X size={16} />
				</button>
				<div className="text-center">
					<div className="animate-spin duration-500 rounded-[50%] h-6 w-6 border-2 border-b-transparent border-[#27e0c1] mx-auto mb-2" />
					<p className="text-xs text-[#828c99]">{t("sourceSelector.loading")}</p>
				</div>
			</div>
		);
	}

	if (hasNoSources) {
		return (
			<div
				className={`relative h-full flex items-center justify-center ${styles.glassContainer} ${styles.dragRegion}`}
				style={{ minHeight: "100vh" }}
			>
				<button
					type="button"
					data-testid="source-selector-close-button"
					aria-label={tc("actions.close")}
					title={tc("actions.close")}
					onClick={handleClose}
					className={`absolute top-3 right-3 ${styles.closeBtn}`}
				>
					<X size={16} />
				</button>
				<div className="max-w-[320px] px-6 text-center">
					<h2 className="text-sm font-semibold text-[#ffffff]">{t("sourceSelector.emptyTitle")}</h2>
					<p className="mt-2 text-xs leading-5 text-[#828c99]">
						{loadFailed
							? t("sourceSelector.loadFailedDescription")
							: t("sourceSelector.emptyDescription")}
					</p>
					<div
						className={`mt-4 flex flex-wrap items-center justify-center gap-2.5 ${styles.noDrag}`}
					>
						<Button
							data-testid="source-selector-cancel-button"
							variant="ghost"
							onClick={handleClose}
							className="h-8 rounded-[9px] border border-[#333a45] px-4 text-[11px] font-medium text-[#f5f7fa] transition-colors duration-150 hover:bg-[#1a1e25] hover:text-[#f5f7fa]"
						>
							{tc("actions.cancel")}
						</Button>
						<Button
							data-testid="source-selector-open-settings-button"
							variant="ghost"
							onClick={handleOpenSettings}
							className="h-8 rounded-[9px] border border-[#333a45] bg-[#232830] px-4 text-[11px] font-medium text-[#f5f7fa] transition-colors duration-150 hover:bg-[#2c323d] hover:text-[#ffffff]"
						>
							{td("permissions.screenRecording.openSettings")}
						</Button>
						<Button
							onClick={() => void fetchSources()}
							className="h-8 rounded-[9px] bg-[#27e0c1] px-5 text-[11px] font-semibold text-[#001b16] transition-transform duration-150 hover:bg-[#8af7e3] active:scale-95"
						>
							{tc("actions.reload")}
						</Button>
					</div>
				</div>
			</div>
		);
	}

	const renderSourceCard = (source: DesktopSource) => {
		const isSelected = selectedSource?.id === source.id;
		const sourceKind = source.id.startsWith("screen:") ? "screen" : "window";
		return (
			<button
				key={source.id}
				type="button"
				data-testid="source-selector-card"
				data-source-kind={sourceKind}
				className={`${styles.sourceCard} ${isSelected ? styles.selected : ""} flex flex-col text-left`}
				onClick={() => handleSourceSelect(source)}
			>
				<div className={styles.thumb}>
					<img
						src={source.thumbnail || ""}
						alt={source.name}
						className="w-full h-full object-cover"
					/>
				</div>
				<div className="flex items-center gap-[7px] px-[11px] py-[9px]">
					{source.appIcon ? (
						<img src={source.appIcon} alt="" className={styles.icon} />
					) : (
						<span className={styles.iconFallback}>
							<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor">
								<circle cx="12" cy="12" r="10" />
							</svg>
						</span>
					)}
					<div className={`${styles.name} truncate`}>{source.name}</div>
				</div>
			</button>
		);
	};

	const lockedSources = lockedKind === "screen" ? screenSources : windowSources;

	return (
		<div className={`h-screen flex flex-col ${styles.glassContainer}`}>
			{lockedKind ? (
				<div className="flex-1 flex flex-col min-h-0">
					<div
						className={`flex items-center justify-between gap-2 px-4 py-3.5 border-b border-[#191d24] flex-shrink-0 ${styles.dragRegion}`}
					>
						<h1 className="m-0 text-[14px] font-semibold text-[#ffffff]">
							{lockedKind === "screen"
								? t("sourceSelector.screens", { count: String(screenSources.length) })
								: t("sourceSelector.windows", { count: String(windowSources.length) })}
						</h1>
						<button
							type="button"
							data-testid="source-selector-close-button"
							aria-label={tc("actions.close")}
							title={tc("actions.close")}
							onClick={handleClose}
							className={styles.closeBtn}
						>
							<X size={16} />
						</button>
					</div>
					<div className="flex-1 min-h-0 px-[18px] pt-[18px] pb-1.5">
						<div
							className={`grid h-full auto-rows-min grid-cols-2 gap-3.5 overflow-y-auto pr-1.5 ${styles.sourceGridScroll}`}
						>
							{lockedSources.map(renderSourceCard)}
						</div>
					</div>
				</div>
			) : (
				<Tabs
					defaultValue={screenSources.length === 0 ? "windows" : "screens"}
					className="flex-1 flex flex-col min-h-0"
				>
					<div
						className={`flex items-center gap-2 p-3.5 border-b border-[#191d24] flex-shrink-0 ${styles.dragRegion}`}
					>
						<TabsList className="flex flex-1 items-center gap-1.5 h-auto p-0 rounded-none bg-transparent">
							<TabsTrigger
								value="screens"
								className={`flex-1 h-10 rounded-[11px] text-[13.5px] font-medium text-[#828c99] border border-transparent transition-all data-[state=active]:bg-[#232830] data-[state=active]:border-[#333a45] data-[state=active]:text-[#ffffff] data-[state=active]:font-semibold data-[state=active]:shadow-none ${styles.noDrag}`}
							>
								{t("sourceSelector.screens", { count: String(screenSources.length) })}
							</TabsTrigger>
							<TabsTrigger
								value="windows"
								className={`flex-1 h-10 rounded-[11px] text-[13.5px] font-medium text-[#828c99] border border-transparent transition-all data-[state=active]:bg-[#232830] data-[state=active]:border-[#333a45] data-[state=active]:text-[#ffffff] data-[state=active]:font-semibold data-[state=active]:shadow-none ${styles.noDrag}`}
							>
								{t("sourceSelector.windows", { count: String(windowSources.length) })}
							</TabsTrigger>
						</TabsList>
						<button
							type="button"
							data-testid="source-selector-close-button"
							aria-label={tc("actions.close")}
							title={tc("actions.close")}
							onClick={handleClose}
							className={styles.closeBtn}
						>
							<X size={16} />
						</button>
					</div>
					<div className="flex-1 min-h-0 px-[18px] pt-[18px] pb-1.5">
						<TabsContent value="screens" className="h-full mt-0">
							<div
								className={`grid h-full auto-rows-min grid-cols-2 gap-3.5 overflow-y-auto pr-1.5 ${styles.sourceGridScroll}`}
							>
								{screenSources.map(renderSourceCard)}
							</div>
						</TabsContent>
						<TabsContent value="windows" className="h-full mt-0">
							<div
								className={`grid h-full auto-rows-min grid-cols-2 gap-3.5 overflow-y-auto pr-1.5 ${styles.sourceGridScroll}`}
							>
								{windowSources.map(renderSourceCard)}
							</div>
						</TabsContent>
					</div>
				</Tabs>
			)}
			<div className="flex justify-end gap-2.5 border-t border-[#191d24] px-[18px] py-4">
				<Button
					data-testid="source-selector-cancel-button"
					variant="ghost"
					onClick={() => window.close()}
					className="h-9 rounded-[9px] border border-[#333a45] px-4 text-[13px] font-medium text-[#f5f7fa] transition-colors duration-150 hover:bg-[#1a1e25] hover:text-[#f5f7fa]"
				>
					{tc("actions.cancel")}
				</Button>
				<Button
					data-testid="source-selector-share-button"
					onClick={handleShare}
					disabled={!selectedSource}
					className="h-9 rounded-[9px] bg-[#27e0c1] px-5 text-[13px] font-semibold text-[#001b16] transition-transform duration-150 hover:bg-[#8af7e3] active:scale-95 disabled:bg-[#232830] disabled:border disabled:border-[#242932] disabled:text-[#565f6b] disabled:opacity-100"
				>
					{tc("actions.share")}
				</Button>
			</div>
		</div>
	);
}
