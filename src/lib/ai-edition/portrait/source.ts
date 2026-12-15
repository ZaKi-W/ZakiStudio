import type { MatteGenerateResult } from "@/native/contracts";
import type { AxcutAsset, AxcutDocument } from "../schema";

export function portraitSource(asset: AxcutAsset, main: boolean) {
	if (main) {
		const sourcePath = asset.originalPath;
		const mattePath =
			asset.mainMatte?.sourcePath === sourcePath ? asset.mainMatte.mattePath : undefined;
		return { assetId: asset.id, main, sourcePath, mattePath };
	}
	const track = asset.cameraTrack;
	if (!track?.visible) return null;
	return { assetId: asset.id, main, sourcePath: track.sourcePath, mattePath: track.mattePath };
}

// Segmentation can finish after the user has edited, removed or relinked the source.
export function attachPortraitMatte(
	doc: AxcutDocument,
	target: NonNullable<ReturnType<typeof portraitSource>>,
	result: MatteGenerateResult,
): AxcutDocument | null {
	const asset = doc.assets.find((item) => item.id === target.assetId);
	if (
		!asset ||
		!result.mattePath ||
		portraitSource(asset, target.main)?.sourcePath !== target.sourcePath
	)
		return null;
	const matte = {
		sourcePath: target.sourcePath,
		mattePath: result.mattePath,
		matteKey: result.matteKey,
		matteEngine: result.engine,
		matteGeneratedAt: new Date().toISOString(),
	};
	const updated = target.main
		? { ...asset, mainMatte: matte }
		: { ...asset, cameraTrack: { ...asset.cameraTrack!, ...matte } };
	return { ...doc, assets: doc.assets.map((item) => (item === asset ? updated : item)) };
}
