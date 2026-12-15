import { appleVisionEngine } from "./appleVision";
import type { MatteEngine } from "./engine";

/**
 * Which engine a host runs.
 *
 * The ONE place that answers "what does this platform use". Everything downstream
 * (the service, the IPC contract, the document's `matteEngine` tag) reads the
 * engine's own `id` rather than re-deriving it from `process.platform`, so adding
 * a platform cannot leave a stale platform→id mapping behind somewhere else.
 *
 * Windows (`onnx-rvm`, Robust Video Matting through ONNX Runtime) is not wired yet:
 * it lands with its own helper and model download, at which point this function
 * gains a `win32` branch. Until then Windows reports "unavailable" through
 * `MatteService.capabilities()` rather than pretending to have an engine.
 */
export function defaultEngineFor(platform: NodeJS.Platform): MatteEngine | null {
	if (platform === "darwin") return appleVisionEngine;
	return null;
}
