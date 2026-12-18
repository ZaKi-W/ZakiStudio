import {
	Battery,
	BookText,
	Check,
	Gauge,
	Globe,
	Keyboard,
	Settings,
	SlidersHorizontal,
	Sparkles,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ShortcutsSettingsPanel } from "@/components/video-editor/ShortcutsConfigDialog";
import { useI18n, useScopedT } from "@/contexts/I18nContext";
import { getAvailableLocales, getLocaleName, getLocaleShort } from "@/i18n/loader";
import { useLlmStore } from "@/lib/ai-edition/store/llmStore";
import {
	type PreviewPerformanceMode,
	usePreviewPerformanceStore,
} from "@/lib/ai-edition/store/previewPerformance";
import {
	readSttVocabulary,
	writeSttVocabulary,
} from "@/lib/ai-edition/transcription/promptSettings";

export type SettingsSection = "general" | "shortcuts";

interface AppSettingsDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	initialSection?: SettingsSection;
}

export function AppSettingsDialog({
	open,
	onOpenChange,
	initialSection = "general",
}: AppSettingsDialogProps) {
	const t = useScopedT("editor");
	const setShowModelSwitcher = useLlmStore((s) => s.setShowModelSwitcher);
	const showModelSwitcher = useLlmStore((s) => s.showModelSwitcher);
	const ts = useScopedT("shortcuts");
	const tSettings = useScopedT("settings");
	const { locale, setLocale } = useI18n();
	const previewMode = usePreviewPerformanceStore((s) => s.mode);
	const setPreviewMode = usePreviewPerformanceStore((s) => s.setMode);
	const [section, setSection] = useState<SettingsSection>(initialSection);
	const [vocabulary, setVocabulary] = useState<string>(() => readSttVocabulary());

	useEffect(() => {
		if (open) {
			setSection(initialSection);
			setVocabulary(readSttVocabulary());
		}
	}, [open, initialSection]);

	const navItems: Array<{ id: SettingsSection; label: string; icon: typeof SlidersHorizontal }> = [
		{ id: "general", label: t("settingsDialog.general"), icon: SlidersHorizontal },
		{ id: "shortcuts", label: t("settingsDialog.shortcuts"), icon: Keyboard },
	];

	const performanceOptions: Array<{
		mode: PreviewPerformanceMode;
		label: string;
		description: string;
		icon: typeof Sparkles;
	}> = [
		{
			mode: "quality",
			label: t("settingsDialog.previewModes.quality"),
			description: t("settingsDialog.previewModes.qualityDesc"),
			icon: Sparkles,
		},
		{
			mode: "performance",
			label: t("settingsDialog.previewModes.performance"),
			description: t("settingsDialog.previewModes.performanceDesc"),
			icon: Gauge,
		},
		{
			mode: "power-saving",
			label: t("settingsDialog.previewModes.powerSaving"),
			description: t("settingsDialog.previewModes.powerSavingDesc"),
			icon: Battery,
		},
	];

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				data-testid="app-settings-dialog"
				className="bg-[#0b0e12] border-white/10 text-white max-w-[680px] h-[540px] max-h-[85vh] p-0 gap-0 overflow-hidden flex flex-col"
			>
				<DialogHeader className="shrink-0 px-5 py-3.5 border-b border-white/10">
					<DialogTitle className="flex items-center gap-2 text-sm font-semibold">
						<Settings className="w-4 h-4 text-[#7366FF]" />
						{t("settingsDialog.title")}
					</DialogTitle>
				</DialogHeader>

				<div className="flex flex-1 min-h-0">
					<nav
						aria-label={t("settingsDialog.title")}
						className="w-[184px] shrink-0 border-r border-white/10 bg-[#080a0d] p-2.5 flex flex-col gap-1"
					>
						{navItems.map(({ id, label, icon: Icon }) => {
							const active = section === id;
							return (
								<button
									key={id}
									type="button"
									data-testid={`settings-nav-${id}`}
									aria-current={active ? "page" : undefined}
									onClick={() => setSection(id)}
									className={[
										"flex items-center gap-2.5 w-full px-3 py-2 rounded-lg text-xs font-medium text-left transition-colors cursor-pointer",
										active
											? "bg-[#7366FF]/15 text-[#7366FF]"
											: "text-slate-400 hover:bg-white/5 hover:text-slate-200",
									].join(" ")}
								>
									<Icon className="w-3.5 h-3.5 shrink-0" />
									<span className="truncate">{label}</span>
								</button>
							);
						})}
					</nav>

					<div className="flex-1 min-w-0 min-h-0 p-5 flex flex-col overflow-hidden">
						{section === "general" ? (
							<div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-6">
								<section>
									<div className="flex items-center gap-2 mb-1">
										<Globe className="w-3.5 h-3.5 text-[#7366FF]" />
										<h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
											{t("settingsDialog.language")}
										</h3>
									</div>
									<p className="text-xs text-slate-400 mb-3">
										{t("settingsDialog.languageDescription")}
									</p>
									<div className="grid grid-cols-2 gap-1.5" data-testid="settings-language-list">
										{getAvailableLocales().map((code) => {
											const selected = code === locale;
											return (
												<button
													key={code}
													type="button"
													data-testid={`settings-lang-${code}`}
													aria-pressed={selected}
													onClick={() => setLocale(code)}
													className={[
														"flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs transition-colors cursor-pointer text-left",
														selected
															? "bg-[#7366FF]/12 border-[#7366FF]/60 text-white"
															: "bg-white/[0.03] border-white/10 text-slate-300 hover:bg-white/[0.06] hover:border-white/20",
													].join(" ")}
												>
													<span className="truncate font-medium">{getLocaleName(code)}</span>
													<span className="flex items-center gap-1.5 shrink-0">
														<span className="text-[10px] font-mono text-slate-400">
															{getLocaleShort(code)}
														</span>
														{selected ? <Check className="w-3.5 h-3.5 text-[#7366FF]" /> : null}
													</span>
												</button>
											);
										})}
									</div>
								</section>

								<section className="pt-4 border-t border-white/10">
									<div className="flex items-center gap-2 mb-1">
										<Gauge className="w-3.5 h-3.5 text-[#7366FF]" />
										<h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
											{t("settingsDialog.previewPerformance")}
										</h3>
									</div>
									<p className="text-xs text-slate-400 mb-3">
										{t("settingsDialog.previewPerformanceDescription")}
									</p>
									<div className="space-y-1.5">
										{performanceOptions.map(({ mode, label, description, icon: Icon }) => {
											const selected = previewMode === mode;
											return (
												<button
													key={mode}
													type="button"
													aria-pressed={selected}
													onClick={() => setPreviewMode(mode)}
													className={[
														"flex items-center justify-between gap-3 w-full px-3 py-2.5 rounded-lg border text-left transition-colors cursor-pointer",
														selected
															? "bg-[#7366FF]/12 border-[#7366FF]/60 text-white"
															: "bg-white/[0.03] border-white/10 text-slate-300 hover:bg-white/[0.06] hover:border-white/20",
													].join(" ")}
												>
													<span className="flex items-center gap-2.5 min-w-0">
														<Icon className="w-4 h-4 shrink-0 text-[#7366FF]" />
														<span className="flex flex-col min-w-0">
															<span className="text-xs font-semibold">{label}</span>
															<span className="text-[11px] text-slate-400">{description}</span>
														</span>
													</span>
													{selected ? <Check className="w-4 h-4 shrink-0 text-[#7366FF]" /> : null}
												</button>
											);
										})}
									</div>
								</section>

								<section className="pt-4 border-t border-white/10">
									<div className="flex items-center gap-2 mb-1">
										<BookText className="w-3.5 h-3.5 text-[#7366FF]" />
										<h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
											{tSettings("captions.vocabularyTitle")}
										</h3>
									</div>
									<p className="text-xs text-slate-400 mb-3">
										{tSettings("captions.vocabularyHint")}
									</p>
									<textarea
										value={vocabulary}
										placeholder={tSettings("captions.vocabularyPlaceholder")}
										rows={3}
										onChange={(e) => {
											const next = e.target.value;
											setVocabulary(next);
											writeSttVocabulary(next);
										}}
										className="w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs leading-relaxed text-slate-100 placeholder:text-slate-500 focus:border-[#7366FF]/60 focus:outline-none resize-y"
									/>
								</section>
								<details className="pt-4 border-t border-white/10 text-xs text-slate-300">
									<summary className="cursor-pointer">{t("providerSettings.advanced")}</summary>
									<label className="mt-3 flex items-center gap-2">
										<input
											type="checkbox"
											checked={showModelSwitcher}
											onChange={(e) => setShowModelSwitcher(e.target.checked)}
										/>
										{t("settingsDialog.showModelSwitcher")}
									</label>
								</details>
							</div>
						) : (
							<div className="flex flex-col flex-1 min-h-0" data-testid="settings-shortcuts-pane">
								<div className="flex items-center gap-2 mb-3 shrink-0">
									<Keyboard className="w-4 h-4 text-[#7366FF]" />
									<h3 className="text-sm font-semibold text-white">{ts("title")}</h3>
								</div>
								<ShortcutsSettingsPanel
									active={open && section === "shortcuts"}
									onSaved={() => onOpenChange(false)}
								/>
							</div>
						)}
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
