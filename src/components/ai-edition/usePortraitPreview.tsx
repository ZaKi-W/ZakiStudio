import { useState } from "react";
import { toFileUrl } from "@/components/video-editor/projectPersistence";
import { DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND } from "@/lib/ai-edition/portrait/config";
import { resolvePortraitRenderParams } from "@/lib/ai-edition/portrait/renderParams";
import { useEditorSettingsValue } from "@/lib/ai-edition/store/useEditorSettings";
import { classifyWallpaper, resolveImageWallpaperUrl } from "@/lib/wallpaper";
import { PortraitCanvas } from "./PortraitCanvas";

/** Reuse the exact CSS grammar the screen wallpaper accepts: hex/colour, any
 *  gradient the wallpaper picker can produce, or a cover-fitted image. */
function virtualBackgroundStyle(value: string): React.CSSProperties {
	const wallpaper = classifyWallpaper(value);
	if (wallpaper.kind === "color") return { backgroundColor: wallpaper.value };
	if (wallpaper.kind === "gradient") {
		return { backgroundImage: wallpaper.value, backgroundSize: "cover" };
	}
	try {
		return {
			backgroundImage: `url(${resolveImageWallpaperUrl(wallpaper.path)})`,
			backgroundSize: "cover",
			backgroundPosition: "center",
			backgroundRepeat: "no-repeat",
		};
	} catch {
		return {};
	}
}

/** Shared by the primary talking-head video and the separate webcam overlay.
 * Always mount render(). Hide the source video only once active becomes true. */
export function usePortraitPreview(
	videoEl: HTMLVideoElement | null,
	mattePath: string | null | undefined,
) {
	const portraitMode = useEditorSettingsValue((settings) => settings.portraitMode);
	const portraitBlurStrength = useEditorSettingsValue((settings) => settings.portraitBlurStrength);
	const portraitVirtualBackground = useEditorSettingsValue(
		(settings) => settings.portraitVirtualBackground,
	);
	const portraitOutlineEnabled = useEditorSettingsValue(
		(settings) => settings.portraitOutlineEnabled,
	);
	const portraitOutlineColor = useEditorSettingsValue((settings) => settings.portraitOutlineColor);
	const portraitOutlineWidth = useEditorSettingsValue((settings) => settings.portraitOutlineWidth);

	const portraitParams = resolvePortraitRenderParams({
		mode: portraitMode,
		blurStrength: portraitBlurStrength,
		outlineEnabled: portraitOutlineEnabled,
		outlineColor: portraitOutlineColor,
		outlineWidth: portraitOutlineWidth,
		outputHeight: videoEl?.videoHeight ?? 1080,
		matteHeight: videoEl?.videoHeight ?? 1080,
	});
	const [preview, setPreview] = useState<{
		video: HTMLVideoElement;
		path: string;
		status: "ready" | "failed";
	} | null>(null);
	const enabled = Boolean(videoEl && mattePath && portraitParams.needsMatte);
	if (preview && (!enabled || preview.video !== videoEl || preview.path !== mattePath)) {
		setPreview(null);
	}

	function render(className: string, style: React.CSSProperties): React.ReactNode {
		if (!enabled || !videoEl || !mattePath || preview?.status === "failed") return null;
		const canvasStyle: React.CSSProperties =
			portraitParams.modeCode === 3
				? {
						...style,
						...virtualBackgroundStyle(
							portraitVirtualBackground ?? DEFAULT_PORTRAIT_VIRTUAL_BACKGROUND,
						),
					}
				: style;

		return (
			<PortraitCanvas
				key={mattePath}
				cameraVideo={videoEl}
				matteSrc={toFileUrl(mattePath)}
				params={portraitParams}
				className={className}
				style={{
					position: "absolute",
					top: 0,
					left: 0,
					...canvasStyle,
					visibility: preview?.status === "ready" ? canvasStyle.visibility : "hidden",
				}}
				onReady={() => setPreview({ video: videoEl, path: mattePath, status: "ready" })}
				onError={() => setPreview({ video: videoEl, path: mattePath, status: "failed" })}
			/>
		);
	}

	const active = preview?.status === "ready";
	return { active, cutoutActive: active && portraitMode === "cutout", render };
}
