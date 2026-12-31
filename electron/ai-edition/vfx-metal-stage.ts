import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	buildH264EncodeArgs,
	probeVfxFfmpegCapabilities,
	type VfxH264Encoder,
} from "./vfx-ffmpeg-encoder";
import { assertSafeWorkspacePath, serializeSafeWorkspacePathHelper } from "./vfx-path-guard";

const execFileAsync = promisify(execFile);

export const METAL_STAGE_ENGINE_VERSION = "1.2.0";

export const METAL_STAGE_CARRIERS = [
	"glass-card",
	"iphone",
	"macbook",
	"ai-chip",
	"book-cover",
] as const;
export type MetalStageCarrier = (typeof METAL_STAGE_CARRIERS)[number];

export const METAL_STAGE_RIGS = [
	"flip-reveal",
	"macro-pullback",
	"orbit-hero",
	"float-tilt",
	"push-into-screen",
] as const;
export type MetalStageRig = (typeof METAL_STAGE_RIGS)[number];

export const METAL_STAGE_MATERIALS = [
	"silver-alu",
	"space-black",
	"natural-titanium",
	"frosted-glass",
	"matte-cream",
] as const;
export type MetalStageMaterial = (typeof METAL_STAGE_MATERIALS)[number];

export interface MetalStageProbeResult {
	available: boolean;
	reason?: string;
	platform: NodeJS.Platform;
	arch: string;
	device: string | null;
	engineVersion: string;
	carriers: readonly MetalStageCarrier[];
	rigs: readonly MetalStageRig[];
	materials: readonly MetalStageMaterial[];
	shadersReady: boolean;
	capabilities: {
		gpu: boolean;
		silentVideoEncode: boolean;
		audioMix: boolean;
		multiClipBake: boolean;
		fullExport: boolean;
	};
	gpu: {
		available: boolean;
		device: string | null;
		helperPath: string | null;
		reason?: string;
	};
	encoder: {
		available: boolean;
		ffmpegPath: string | null;
		codec: VfxH264Encoder | null;
		availableCodecs: VfxH264Encoder[];
		hasLibx264: boolean;
		hasVideoToolbox: boolean;
		pixelFormat: "yuv420p";
		supportsAlpha: false;
		reason?: string;
	};
	audioFilters: {
		available: boolean;
		hasAmix: boolean;
		hasAlimiter: boolean;
		hasApad: boolean;
		reason?: string;
	};
	fallback: string;
}

export interface MetalStageRenderRequest {
	workspaceDir: string;
	carrier: MetalStageCarrier;
	rig: MetalStageRig;
	material?: MetalStageMaterial;
	texture?: string;
	/** Optional design source file (e.g. SVG/HTML/capture metadata) archived alongside the render. */
	designSource?: string;
	/** Optional playback window in the composed scene for reproducible re-renders. */
	playbackWindow?: { startSec: number; endSec: number };
	durationSec: number;
	fps?: number;
	width?: number;
	height?: number;
	samples?: number;
	bg?: string;
	accent?: string;
	grain?: number;
	aspect?: number;
	targetUv?: { u0: number; v0: number; u1: number; v1: number };
	out: string;
	ffmpegPath: string;
	cacheDir?: string;
	/** Optional engine version override (used by cache-invalidation tests). */
	engineVersion?: string;
	signal?: AbortSignal;
	onProgress?: (progress: { frame: number; totalFrames: number; percent: number }) => void;
}

export interface MetalStageRenderMetadata {
	engineVersion: string;
	device: string;
	cacheKey: string;
	outputSha256: string;
	cached: boolean;
	reusedFromArchive?: boolean;
	sourceTexture: string | null;
	archivedTexture: string | null;
	sourceDesignFile: string | null;
	archivedDesignFile: string | null;
	captureMetadata: Record<string, unknown> | null;
	captureSidecarSha256?: string | null;
	textureSha256: string;
	playbackWindow: { startSec: number; endSec: number } | null;
	params: {
		carrier: MetalStageCarrier;
		rig: MetalStageRig;
		material: MetalStageMaterial;
		width: number;
		height: number;
		durationSec: number;
		fps: number;
		samples: number;
		bg: string;
		accent: string;
		grain: number;
		aspect: number;
		uvRect: [number, number, number, number];
	};
	frames: number;
	timingsMs: {
		coldCompileMs: number;
		renderAndEncodeMs: number;
		totalMs: number;
	};
}

export interface MetalStageRenderResult {
	outputPath: string;
	metadataPath: string;
	archivedTexturePath: string | null;
	cacheKey: string;
	cached: boolean;
	reusedFromArchive?: boolean;
	device: string;
	engineVersion: string;
	frames: number;
	timingsMs: {
		coldCompileMs: number;
		renderAndEncodeMs: number;
		totalMs: number;
	};
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const REQUIRED_SHADERS = [
	"core/common.metal",
	"core/studio.metal",
	"core/surface.metal",
	"core/optics.metal",
	"core/post.metal",
	"cameras/rig.metal",
	"carriers/carrier_glass_card.metal",
	"carriers/carrier_iphone.metal",
	"carriers/carrier_macbook.metal",
	"carriers/carrier_ai_chip.metal",
	"carriers/carrier_book_cover.metal",
] as const;

export function getMetalStageSourceDir(): string {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const candidates = [
		process.resourcesPath ? path.join(process.resourcesPath, "metal-stage") : "",
		path.join(here, "native-engines", "metal-stage"),
		path.join(process.cwd(), "electron", "ai-edition", "native-engines", "metal-stage"),
	].filter(Boolean);
	for (const candidate of candidates) {
		if (existsSync(path.join(candidate, "core", "common.metal"))) {
			return candidate;
		}
	}
	return candidates[0];
}

export function checkMetalShadersReady(shaderDir = getMetalStageSourceDir()): boolean {
	return REQUIRED_SHADERS.every((rel) => existsSync(path.join(shaderDir, rel)));
}

export function getBundledMetalHelperPath(arch: string = process.arch): string | null {
	const archTag = arch === "x64" ? "darwin-x64" : "darwin-arm64";
	const candidates = [
		process.resourcesPath
			? path.join(process.resourcesPath, "electron", "native", "bin", archTag, "metal-stage-render")
			: "",
		process.resourcesPath ? path.join(process.resourcesPath, "native", "metal-stage-render") : "",
		path.join(process.cwd(), "electron", "native", "bin", archTag, "metal-stage-render"),
	].filter(Boolean);
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

/**
 * Resolves a relative path safely inside an allowed workspace root prefix,
 * using component-wise symlink & realpath ancestor validation from `vfx-path-guard.ts`.
 */
export async function resolveSafeWorkspacePath(
	workspaceDir: string,
	relativePath: string,
	allowedPrefixes: readonly string[],
	mustExist: boolean,
): Promise<string> {
	return assertSafeWorkspacePath(workspaceDir, relativePath, allowedPrefixes, {
		mustExist,
		rejectHardlinks: mustExist,
	});
}

export function normalizeTargetUv(
	raw?: { u0?: number; v0?: number; u1?: number; v1?: number } | null,
): [number, number, number, number] {
	if (!raw || typeof raw !== "object") return [0, 0, 1, 1];
	const u0 = Number(raw.u0);
	const v0 = Number(raw.v0);
	const u1 = Number(raw.u1);
	const v1 = Number(raw.v1);
	if (
		Number.isFinite(u0) &&
		Number.isFinite(v0) &&
		Number.isFinite(u1) &&
		Number.isFinite(v1) &&
		u0 >= 0 &&
		v0 >= 0 &&
		u1 <= 1 &&
		v1 <= 1 &&
		u1 > u0 + 1e-4 &&
		v1 > v0 + 1e-4
	) {
		return [
			Math.round(u0 * 10000) / 10000,
			Math.round(v0 * 10000) / 10000,
			Math.round(u1 * 10000) / 10000,
			Math.round(v1 * 10000) / 10000,
		];
	}
	return [0, 0, 1, 1];
}

export function validateMetalRenderRequest(req: MetalStageRenderRequest) {
	if (!METAL_STAGE_CARRIERS.includes(req.carrier)) {
		throw new Error(`Unsupported carrier: ${String(req.carrier)}`);
	}
	if (!METAL_STAGE_RIGS.includes(req.rig)) {
		throw new Error(`Unsupported camera rig: ${String(req.rig)}`);
	}
	const material = req.material ?? "frosted-glass";
	if (!METAL_STAGE_MATERIALS.includes(material)) {
		throw new Error(`Unsupported material preset: ${String(material)}`);
	}
	const width = Math.round((req.width ?? 1920) / 2) * 2;
	const height = Math.round((req.height ?? 1080) / 2) * 2;
	if (!Number.isFinite(width) || width < 320 || width > 3840) {
		throw new Error(`Width out of bounds (320..3840): ${req.width}`);
	}
	if (!Number.isFinite(height) || height < 240 || height > 3840) {
		throw new Error(`Height out of bounds (240..3840): ${req.height}`);
	}
	const durationSec = Number(req.durationSec);
	if (!Number.isFinite(durationSec) || durationSec < 0.2 || durationSec > 15) {
		throw new Error(`Duration out of bounds (0.2..15s): ${req.durationSec}`);
	}
	const fps = Math.round(req.fps ?? 60);
	if (!Number.isFinite(fps) || fps < 15 || fps > 60) {
		throw new Error(`FPS out of bounds (15..60): ${req.fps}`);
	}
	const samples = Math.round(req.samples ?? 16);
	if (!Number.isFinite(samples) || samples < 1 || samples > 64) {
		throw new Error(`Samples out of bounds (1..64): ${req.samples}`);
	}
	const bg = req.bg ?? "#0D0E12";
	if (!HEX_COLOR_RE.test(bg)) {
		throw new Error(`Invalid hex background color: ${bg}`);
	}
	const accent = req.accent ?? "#0D99FF";
	if (!HEX_COLOR_RE.test(accent)) {
		throw new Error(`Invalid hex accent color: ${accent}`);
	}
	const grain = req.grain ?? 0.25;
	if (!Number.isFinite(grain) || grain < 0 || grain > 1) {
		throw new Error(`Grain out of bounds (0..1): ${req.grain}`);
	}
	if (!req.out.toLowerCase().endsWith(".mp4")) {
		throw new Error(`Output path must end with .mp4: ${req.out}`);
	}
	return {
		carrier: req.carrier,
		rig: req.rig,
		material,
		width,
		height,
		durationSec,
		fps,
		samples,
		bg,
		accent,
		grain,
		aspect: req.aspect && Number.isFinite(req.aspect) && req.aspect > 0 ? req.aspect : 0,
		uvRect: normalizeTargetUv(req.targetUv),
	};
}

/**
 * Probes actual FFmpeg executable capabilities (h264_videotoolbox / libx264 /
 * libopenh264 + amix/alimiter/apad audio filters).
 */
export async function probeFfmpegCapabilities(ffmpegPath?: string | null): Promise<{
	encoder: MetalStageProbeResult["encoder"];
	audioFilters: MetalStageProbeResult["audioFilters"];
	silentVideoEncode: boolean;
	audioMix: boolean;
	multiClipBake: boolean;
	fullExport: boolean;
}> {
	const caps = await probeVfxFfmpegCapabilities(ffmpegPath);
	return {
		encoder: {
			available: caps.silentVideoEncode,
			ffmpegPath: caps.ffmpegPath,
			codec: caps.videoCodec,
			availableCodecs: caps.availableVideoCodecs,
			hasLibx264: caps.hasLibx264,
			hasVideoToolbox: caps.hasVideoToolbox,
			pixelFormat: "yuv420p",
			supportsAlpha: false,
			reason: caps.silentVideoEncode ? undefined : caps.reason,
		},
		audioFilters: {
			available: caps.audioMix,
			hasAmix: caps.filters.amix,
			hasAlimiter: caps.filters.alimiter,
			hasApad: caps.filters.apad,
			reason: caps.audioMix ? undefined : caps.reason,
		},
		silentVideoEncode: caps.silentVideoEncode,
		audioMix: caps.audioMix,
		multiClipBake: caps.multiClipBake,
		fullExport: caps.fullExport,
	};
}

/**
 * Ensures a compiled Metal host binary exists on macOS.
 * Prefers the pre-signed bundled helper (`electron/native/bin/darwin-<arch>/metal-stage-render`);
 * falls back to on-demand dev compilation only when invoked.
 */
export async function ensureMetalStageBinary(
	cacheDir = path.join(os.tmpdir(), "zakistudio-metal-stage-cache"),
): Promise<{ binaryPath: string; compileMs: number } | { error: string }> {
	if (process.platform !== "darwin") {
		return { error: `Metal 3D engine requires macOS (current platform: ${process.platform})` };
	}
	const bundled = getBundledMetalHelperPath();
	if (bundled) {
		return { binaryPath: bundled, compileMs: 0 };
	}
	const srcDir = getMetalStageSourceDir();
	const renderMm = path.join(srcDir, "host", "render.mm");
	if (!existsSync(renderMm)) {
		return { error: `Missing Metal helper binary and source: ${renderMm}` };
	}
	const sourceHash = createHash("sha256")
		.update(await fs.readFile(renderMm))
		.digest("hex")
		.slice(0, 12);
	await fs.mkdir(cacheDir, { recursive: true });
	const binPath = path.join(cacheDir, `metal-stage-render-${process.arch}-${sourceHash}`);
	if (existsSync(binPath)) {
		return { binaryPath: binPath, compileMs: 0 };
	}
	const started = Date.now();
	const tmpBin = `${binPath}.tmp.${process.pid}`;
	try {
		await execFileAsync("clang++", [
			"-std=c++17",
			"-ObjC++",
			"-O2",
			"-fobjc-arc",
			renderMm,
			"-framework",
			"Metal",
			"-framework",
			"Foundation",
			"-framework",
			"CoreGraphics",
			"-framework",
			"ImageIO",
			"-o",
			tmpBin,
		]);
		await fs.rename(tmpBin, binPath);
		return { binaryPath: binPath, compileMs: Date.now() - started };
	} catch (error) {
		await fs.rm(tmpBin, { force: true }).catch(() => undefined);
		return {
			error: `Failed to compile Metal host binary: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export async function probeMetalStage(options?: {
	ffmpegPath?: string | null;
	cacheDir?: string;
}): Promise<MetalStageProbeResult> {
	const ffCaps = await probeFfmpegCapabilities(options?.ffmpegPath);
	const shadersReady = checkMetalShadersReady();
	const fallback =
		"Call ZakiVFX.createFallback3DStage({ container, carrier, rig, material, textureUrl, startSec, endSec, bg, accent }) to keep the same texture, duration, and dark-studio aesthetic without Metal.";

	const base = {
		platform: process.platform,
		arch: process.arch,
		engineVersion: METAL_STAGE_ENGINE_VERSION,
		carriers: METAL_STAGE_CARRIERS,
		rigs: METAL_STAGE_RIGS,
		materials: METAL_STAGE_MATERIALS,
		shadersReady,
		encoder: ffCaps.encoder,
		audioFilters: ffCaps.audioFilters,
		fallback,
	};

	if (process.platform !== "darwin") {
		const reason = `Metal 3D rendering is only available on macOS (detected ${process.platform}).`;
		return {
			...base,
			available: false,
			device: null,
			reason,
			capabilities: {
				gpu: false,
				silentVideoEncode: ffCaps.silentVideoEncode,
				audioMix: ffCaps.audioMix,
				multiClipBake: ffCaps.multiClipBake,
				fullExport: ffCaps.fullExport,
			},
			gpu: { available: false, device: null, helperPath: null, reason },
		};
	}

	const bin = await ensureMetalStageBinary(options?.cacheDir);
	if ("error" in bin) {
		return {
			...base,
			available: false,
			device: null,
			reason: bin.error,
			capabilities: {
				gpu: false,
				silentVideoEncode: ffCaps.silentVideoEncode,
				audioMix: ffCaps.audioMix,
				multiClipBake: ffCaps.multiClipBake,
				fullExport: ffCaps.fullExport,
			},
			gpu: { available: false, device: null, helperPath: null, reason: bin.error },
		};
	}

	let gpuAvailable = false;
	let device: string | null = null;
	let gpuReason: string | undefined;
	const shaderDir = getMetalStageSourceDir();
	try {
		const checkArgs = shadersReady ? ["--check", "--shader-dir", shaderDir] : ["--check"];
		const { stdout } = await execFileAsync(bin.binaryPath, checkArgs, { timeout: 10_000 });
		const parsed = JSON.parse(stdout.trim()) as {
			available?: boolean;
			device?: string;
			shadersCompiled?: boolean;
			reason?: string;
		};
		gpuAvailable = Boolean(parsed.available) && parsed.shadersCompiled !== false;
		device = parsed.device ?? null;
		if (!gpuAvailable) gpuReason = parsed.reason ?? "No Metal GPU device available";
	} catch (error) {
		gpuReason = error instanceof Error ? error.message : String(error);
	}

	const shaderReason = shadersReady ? undefined : "Missing Metal .metal shader files";
	const fullAvailable = gpuAvailable && shadersReady && ffCaps.silentVideoEncode;
	const reasons = [gpuReason, shaderReason, ffCaps.encoder.reason].filter(Boolean);
	return {
		...base,
		available: fullAvailable,
		device,
		reason: fullAvailable ? undefined : reasons.join("; "),
		capabilities: {
			gpu: gpuAvailable && shadersReady,
			silentVideoEncode: ffCaps.silentVideoEncode,
			audioMix: ffCaps.audioMix,
			multiClipBake: ffCaps.multiClipBake,
			fullExport: ffCaps.fullExport,
		},
		gpu: {
			available: gpuAvailable,
			device,
			helperPath: bin.binaryPath,
			reason: gpuReason,
		},
	};
}

async function sha256File(filePath: string): Promise<string> {
	return createHash("sha256")
		.update(await fs.readFile(filePath))
		.digest("hex");
}

async function readExistingMeta(
	metaPath: string,
): Promise<Partial<MetalStageRenderMetadata> | null> {
	try {
		const stat = await fs.lstat(metaPath);
		if (!stat.isFile() || stat.isSymbolicLink()) return null;
		return JSON.parse(await fs.readFile(metaPath, "utf8")) as Partial<MetalStageRenderMetadata>;
	} catch {
		return null;
	}
}

/**
 * Copies input texture / optional design source into a portable `sources/`
 * sibling directory under the validated output folder so archived versions
 * remain fully editable & re-renderable even after `work/` is cleared.
 */
async function archivePortableSourceFile(
	workspaceDir: string,
	outPath: string,
	sourcePath: string,
	sha256: string,
): Promise<{ absPath: string; relToOutDir: string }> {
	const outDir = path.dirname(outPath);
	const workspaceReal = await fs.realpath(path.resolve(workspaceDir));
	const relOutDir = path.relative(workspaceReal, outDir).split(path.sep).join("/");
	const ext = path.extname(sourcePath).toLowerCase() || ".png";
	const rawBase =
		path
			.basename(sourcePath, ext)
			.replace(/[^a-zA-Z0-9_-]+/g, "-")
			.slice(0, 32) || "source";
	const relTarget = `${relOutDir}/sources/${rawBase}-${sha256.slice(0, 8)}${ext}`;
	const absPath = await assertSafeWorkspacePath(
		workspaceDir,
		relTarget,
		["output/assets/", "work/"],
		{ mustExist: false },
	);
	await fs.mkdir(path.dirname(absPath), { recursive: true });
	if (path.resolve(sourcePath) !== path.resolve(absPath)) {
		await fs.copyFile(sourcePath, absPath);
	}
	return { absPath, relToOutDir: `sources/${path.basename(absPath)}` };
}

async function tryReadCaptureSidecar(
	workspaceDir: string,
	textureRel: string,
): Promise<{ data: Record<string, unknown>; sha256: string } | null> {
	const sidecarRel = `${textureRel}.capture.json`;
	try {
		const sidecarAbs = await assertSafeWorkspacePath(
			workspaceDir,
			sidecarRel,
			["work/", "input/assets/", "output/"],
			{ mustExist: true, rejectHardlinks: true },
		);
		const raw = await fs.readFile(sidecarAbs, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return null;
		const sha256 = createHash("sha256").update(raw, "utf8").digest("hex");
		return { data: parsed as Record<string, unknown>, sha256 };
	} catch {
		return null;
	}
}

function isFreshCaptureSidecarValid(
	sidecar: { data: Record<string, unknown>; sha256: string },
	textureRel: string,
	textureSha256: string,
	existingMeta: Partial<MetalStageRenderMetadata> | null,
): boolean {
	const declaredPngSha =
		typeof sidecar.data.pngSha256 === "string" ? sidecar.data.pngSha256.trim() : "";
	if (declaredPngSha) {
		return declaredPngSha === textureSha256;
	}
	// Legacy/external sidecar without pngSha256: keep backward compatibility on first use,
	// but reject if the same texture path was overwritten with different PNG bytes while
	// the exact same sidecar file stayed untouched.
	if (
		existingMeta &&
		existingMeta.sourceTexture === textureRel &&
		existingMeta.textureSha256 &&
		existingMeta.textureSha256 !== textureSha256 &&
		existingMeta.captureSidecarSha256 === sidecar.sha256
	) {
		return false;
	}
	return true;
}

async function verifyAndCleanCachedMp4(cachedMp4: string): Promise<boolean> {
	const shaPath = `${cachedMp4}.sha256`;
	if (!existsSync(cachedMp4)) return false;
	try {
		const stat = await fs.lstat(cachedMp4);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
			await fs.rm(cachedMp4, { force: true }).catch(() => undefined);
			await fs.rm(shaPath, { force: true }).catch(() => undefined);
			return false;
		}
		const expectedSha = (await fs.readFile(shaPath, "utf8")).trim();
		if (!/^[0-9a-f]{64}$/i.test(expectedSha)) {
			await fs.rm(cachedMp4, { force: true }).catch(() => undefined);
			await fs.rm(shaPath, { force: true }).catch(() => undefined);
			return false;
		}
		const actualSha = await sha256File(cachedMp4);
		if (actualSha !== expectedSha) {
			await fs.rm(cachedMp4, { force: true }).catch(() => undefined);
			await fs.rm(shaPath, { force: true }).catch(() => undefined);
			return false;
		}
		return true;
	} catch {
		await fs.rm(cachedMp4, { force: true }).catch(() => undefined);
		await fs.rm(shaPath, { force: true }).catch(() => undefined);
		return false;
	}
}

async function writeVerifiedCacheCopy(
	sourceMp4: string,
	cachedMp4: string,
	outputSha256: string,
): Promise<void> {
	const stamp = `${process.pid}.${Date.now()}`;
	const tmpCache = `${cachedMp4}.tmp.${stamp}`;
	const tmpSha = `${cachedMp4}.sha256.tmp.${stamp}`;
	try {
		await fs.copyFile(sourceMp4, tmpCache);
		await fs.writeFile(tmpSha, `${outputSha256}\n`, "utf8");
		await fs.rename(tmpCache, cachedMp4);
		await fs.rename(tmpSha, `${cachedMp4}.sha256`);
	} catch {
		await fs.rm(tmpCache, { force: true }).catch(() => undefined);
		await fs.rm(tmpSha, { force: true }).catch(() => undefined);
	}
}

export async function renderMetalStageClip(
	req: MetalStageRenderRequest,
): Promise<MetalStageRenderResult> {
	const totalStart = Date.now();
	const cfg = validateMetalRenderRequest(req);
	const engineVersion = req.engineVersion ?? METAL_STAGE_ENGINE_VERSION;

	const outPath = await resolveSafeWorkspacePath(
		req.workspaceDir,
		req.out,
		["output/assets/", "work/"],
		false,
	);
	const metadataRel = `${req.out}.meta.json`;
	const metadataPath = await resolveSafeWorkspacePath(
		req.workspaceDir,
		metadataRel,
		["output/assets/", "work/"],
		false,
	);
	const existingMeta = await readExistingMeta(metadataPath);

	let texturePath: string | null = null;
	let textureSha256 = "none";
	let captureMetadata: Record<string, unknown> | null = null;
	let captureSidecarSha256: string | null = null;
	if (req.texture) {
		texturePath = await resolveSafeWorkspacePath(
			req.workspaceDir,
			req.texture,
			["work/", "input/assets/", "output/"],
			true,
		);
		textureSha256 = await sha256File(texturePath);
		const sidecar = await tryReadCaptureSidecar(req.workspaceDir, req.texture);
		if (sidecar && isFreshCaptureSidecarValid(sidecar, req.texture, textureSha256, existingMeta)) {
			captureMetadata = sidecar.data;
			captureSidecarSha256 = sidecar.sha256;
		} else if (existingMeta?.textureSha256 === textureSha256 && existingMeta.captureMetadata) {
			// Only inherit archived capture metadata when the exact same texture is re-used
			// (e.g. after clearing work/); swapping to a new texture clears old crop/UV metadata.
			captureMetadata = existingMeta.captureMetadata as Record<string, unknown>;
			captureSidecarSha256 = existingMeta.captureSidecarSha256 ?? null;
		}
		const crop = captureMetadata?.crop as { width?: number; height?: number } | undefined;
		if (cfg.aspect <= 0 && crop && Number(crop.width) > 0 && Number(crop.height) > 0) {
			cfg.aspect = Number(crop.width) / Number(crop.height);
		}
		if (!req.targetUv && captureMetadata?.targetUv) {
			cfg.uvRect = normalizeTargetUv(
				captureMetadata.targetUv as { u0?: number; v0?: number; u1?: number; v1?: number },
			);
		}
	}

	let designSourcePath: string | null = null;
	let designSha256: string | null = null;
	if (req.designSource) {
		designSourcePath = await resolveSafeWorkspacePath(
			req.workspaceDir,
			req.designSource,
			["work/", "input/assets/", "output/"],
			true,
		);
		designSha256 = await sha256File(designSourcePath);
	}

	const bin = await ensureMetalStageBinary(req.cacheDir);
	if ("error" in bin) throw new Error(bin.error);

	const probe = await probeMetalStage({ ffmpegPath: req.ffmpegPath, cacheDir: req.cacheDir });
	if (!probe.available || !probe.encoder.codec) {
		throw new Error(probe.reason ?? "Metal 3D pipeline unavailable");
	}

	const frames = Math.max(1, Math.round(cfg.durationSec * cfg.fps));
	const cacheKey = createHash("sha256")
		.update(
			JSON.stringify({
				v: engineVersion,
				...cfg,
				frames,
				textureSha256,
			}),
		)
		.digest("hex")
		.slice(0, 20);

	const cachedRel = `work/metal-cache/${cacheKey}.mp4`;
	const cachedMp4 = await resolveSafeWorkspacePath(req.workspaceDir, cachedRel, ["work/"], false);
	await fs.mkdir(path.dirname(outPath), { recursive: true });
	await fs.mkdir(path.dirname(cachedMp4), { recursive: true });

	// Archive portable copies of texture and optional design source on BOTH cache hit and fresh render.
	let archivedTexture: { absPath: string; relToOutDir: string } | null = null;
	if (texturePath) {
		archivedTexture = await archivePortableSourceFile(
			req.workspaceDir,
			outPath,
			texturePath,
			textureSha256,
		);
	}
	let archivedDesign: { absPath: string; relToOutDir: string } | null = null;
	if (designSourcePath && designSha256) {
		archivedDesign = await archivePortableSourceFile(
			req.workspaceDir,
			outPath,
			designSourcePath,
			designSha256,
		);
	}

	// Preserve prior archived designSource & playbackWindow when not overwritten by caller (P1-3).
	const preservedSourceDesign = req.designSource ?? existingMeta?.sourceDesignFile ?? null;
	const preservedArchivedDesign =
		archivedDesign?.relToOutDir ?? existingMeta?.archivedDesignFile ?? null;
	const playbackWindow = req.playbackWindow ?? existingMeta?.playbackWindow ?? null;

	// P1-3: Validate cache file integrity (size > 0 + SHA-256 sidecar) before trusting it.
	// If cache is missing or corrupted, verify intact archived deliverable at outPath whose
	// `.meta.json` matches `cacheKey` AND carries a valid matching `outputSha256`.
	const cacheValid = await verifyAndCleanCachedMp4(cachedMp4);
	let reusableFromArchive = false;
	if (!cacheValid && existsSync(outPath) && existingMeta?.cacheKey === cacheKey) {
		try {
			const stat = await fs.lstat(outPath);
			if (
				stat.isFile() &&
				!stat.isSymbolicLink() &&
				stat.size > 0 &&
				typeof existingMeta.outputSha256 === "string" &&
				/^[0-9a-f]{64}$/i.test(existingMeta.outputSha256)
			) {
				const actualSha = await sha256File(outPath);
				if (existingMeta.outputSha256 === actualSha) {
					reusableFromArchive = true;
					await writeVerifiedCacheCopy(outPath, cachedMp4, actualSha);
				}
			}
		} catch {
			reusableFromArchive = false;
		}
	}

	if (cacheValid || reusableFromArchive) {
		if (!reusableFromArchive) {
			await fs.copyFile(cachedMp4, outPath);
		}
		const outputSha256 = await sha256File(outPath);
		const totalMs = Date.now() - totalStart;
		const meta: MetalStageRenderMetadata = {
			engineVersion,
			device: probe.device ?? "Apple Metal GPU",
			cacheKey,
			outputSha256,
			cached: true,
			reusedFromArchive: reusableFromArchive,
			sourceTexture: req.texture ?? null,
			archivedTexture: archivedTexture?.relToOutDir ?? existingMeta?.archivedTexture ?? null,
			sourceDesignFile: preservedSourceDesign,
			archivedDesignFile: preservedArchivedDesign,
			captureMetadata,
			captureSidecarSha256,
			textureSha256,
			playbackWindow,
			params: cfg,
			frames,
			timingsMs: { coldCompileMs: bin.compileMs, renderAndEncodeMs: 0, totalMs },
		};
		await fs.writeFile(metadataPath, JSON.stringify(meta, null, 2), "utf8");
		req.onProgress?.({ frame: frames, totalFrames: frames, percent: 100 });
		return {
			outputPath: outPath,
			metadataPath,
			archivedTexturePath: archivedTexture?.absPath ?? null,
			cacheKey,
			cached: true,
			reusedFromArchive: reusableFromArchive,
			device: meta.device,
			engineVersion,
			frames,
			timingsMs: meta.timingsMs,
		};
	}

	const renderStart = Date.now();
	const tmpOut = `${outPath}.rendering.${Date.now()}.mp4`;
	const shaderDir = getMetalStageSourceDir();
	const metalArgs = [
		"--shader-dir",
		shaderDir,
		"--carrier",
		cfg.carrier,
		"--rig",
		cfg.rig,
		"--material",
		cfg.material,
		"--width",
		String(cfg.width),
		"--height",
		String(cfg.height),
		"--frames",
		String(frames),
		"--samples",
		String(cfg.samples),
		"--bg",
		cfg.bg,
		"--accent",
		cfg.accent,
		"--grain",
		String(cfg.grain),
	];
	if (cfg.aspect > 0) metalArgs.push("--aspect", String(cfg.aspect));
	if (cfg.uvRect[0] !== 0 || cfg.uvRect[1] !== 0 || cfg.uvRect[2] !== 1 || cfg.uvRect[3] !== 1) {
		metalArgs.push("--uv", cfg.uvRect.join(","));
	}
	if (texturePath) metalArgs.push("--texture", texturePath);

	const ffArgs = [
		"-y",
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgba",
		"-s",
		`${cfg.width}x${cfg.height}`,
		"-r",
		String(cfg.fps),
		"-i",
		"-",
		...buildH264EncodeArgs(probe.encoder.codec, "metal-clip"),
		"-movflags",
		"+faststart",
		tmpOut,
	];

	await new Promise<void>((resolve, reject) => {
		if (req.signal?.aborted) {
			reject(new Error("Metal 3D 渲染已取消"));
			return;
		}
		const metalProc = spawn(bin.binaryPath, metalArgs, { stdio: ["ignore", "pipe", "pipe"] });
		const ffProc = spawn(req.ffmpegPath, ffArgs, { stdio: ["pipe", "ignore", "pipe"] });
		let metalErr = "";
		let ffErr = "";
		let settled = false;

		const cleanup = (err?: Error) => {
			if (settled) return;
			settled = true;
			req.signal?.removeEventListener("abort", onAbort);
			if (err) {
				metalProc.kill("SIGTERM");
				ffProc.kill("SIGTERM");
				reject(err);
			} else {
				resolve();
			}
		};

		const onAbort = () => cleanup(new Error("Metal 3D 渲染已取消"));
		req.signal?.addEventListener("abort", onAbort, { once: true });

		metalProc.stdout.pipe(ffProc.stdin);
		metalProc.stderr.setEncoding("utf8");
		metalProc.stderr.on("data", (chunk: string) => {
			for (const line of chunk.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				if (trimmed.startsWith("{")) {
					try {
						const p = JSON.parse(trimmed) as { frame?: number; total?: number };
						if (p.frame && p.total) {
							req.onProgress?.({
								frame: p.frame,
								totalFrames: p.total,
								percent: Math.min(99, Math.round((p.frame / p.total) * 100)),
							});
						}
					} catch {
						// ignore partial json
					}
				} else {
					metalErr = (metalErr + trimmed + "\n").slice(-2000);
				}
			}
		});
		ffProc.stderr.setEncoding("utf8");
		ffProc.stderr.on("data", (chunk: string) => {
			ffErr = (ffErr + chunk).slice(-2000);
		});

		let metalCode: number | null = null;
		let ffCode: number | null = null;
		const maybeDone = () => {
			if (metalCode === null || ffCode === null) return;
			if (metalCode !== 0) {
				cleanup(new Error(`Metal renderer exited ${metalCode}: ${metalErr.trim()}`));
			} else if (ffCode !== 0) {
				cleanup(new Error(`FFmpeg encoder exited ${ffCode}: ${ffErr.trim()}`));
			} else {
				cleanup();
			}
		};

		metalProc.once("error", (e) => cleanup(e));
		ffProc.once("error", (e) => cleanup(e));
		ffProc.stdin.on("error", () => {
			// handled by close
		});
		metalProc.once("close", (code) => {
			metalCode = code ?? 1;
			if (metalCode !== 0) ffProc.stdin.end();
			maybeDone();
		});
		ffProc.once("close", (code) => {
			ffCode = code ?? 1;
			maybeDone();
		});
	}).catch(async (err) => {
		await fs.rm(tmpOut, { force: true }).catch(() => undefined);
		throw err;
	});

	// Atomically promote rendered file and verified cache copy so interrupted runs never pollute cache.
	await fs.rename(tmpOut, outPath);
	const outputSha256 = await sha256File(outPath);
	await writeVerifiedCacheCopy(outPath, cachedMp4, outputSha256);

	const renderAndEncodeMs = Date.now() - renderStart;
	const totalMs = Date.now() - totalStart;
	const device = probe.device ?? "Apple Metal GPU";
	const meta: MetalStageRenderMetadata = {
		engineVersion,
		device,
		cacheKey,
		outputSha256,
		cached: false,
		reusedFromArchive: false,
		sourceTexture: req.texture ?? null,
		archivedTexture: archivedTexture?.relToOutDir ?? null,
		sourceDesignFile: preservedSourceDesign,
		archivedDesignFile: preservedArchivedDesign,
		captureMetadata,
		captureSidecarSha256,
		textureSha256,
		playbackWindow,
		params: cfg,
		frames,
		timingsMs: { coldCompileMs: bin.compileMs, renderAndEncodeMs, totalMs },
	};
	await fs.writeFile(metadataPath, JSON.stringify(meta, null, 2), "utf8");
	req.onProgress?.({ frame: frames, totalFrames: frames, percent: 100 });
	return {
		outputPath: outPath,
		metadataPath,
		archivedTexturePath: archivedTexture?.absPath ?? null,
		cacheKey,
		cached: false,
		reusedFromArchive: false,
		device,
		engineVersion,
		frames,
		timingsMs: meta.timingsMs,
	};
}

export interface PrepareTextureOptions {
	workspaceDir: string;
	ffmpegPath: string;
	sourceType: "image" | "video-frame";
	/** Relative path under input/, work/, or output/ (for video-frame defaults to input/base-cut.mp4). */
	sourcePath?: string;
	/** Timestamp in seconds when sourceType === "video-frame". */
	timeSec?: number;
	/** Target output width/height (normalized sRGB PNG). */
	width?: number;
	height?: number;
	/** Safe inner margin ratio [0..0.2] padded with background color. */
	safeMargin?: number;
	bg?: string;
	/** Output relative path under work/ or output/assets/ ending with .png. */
	out: string;
}

/**
 * Produces normalized, aspect-ratio-safe sRGB PNG textures from project images
 * or exact video frames for Metal 3D carriers.
 */
export async function prepareMetalTexture(options: PrepareTextureOptions): Promise<{
	outputPath: string;
	sha256: string;
	width: number;
	height: number;
}> {
	if (!options.out.toLowerCase().endsWith(".png")) {
		throw new Error(`Texture output must end with .png: ${options.out}`);
	}
	const width = Math.max(256, Math.min(3840, Math.round((options.width ?? 1600) / 2) * 2));
	const height = Math.max(256, Math.min(3840, Math.round((options.height ?? 1000) / 2) * 2));
	const margin = Math.max(0, Math.min(0.2, options.safeMargin ?? 0));
	const bg = options.bg && HEX_COLOR_RE.test(options.bg) ? options.bg : "#0D0E12";

	const srcRel =
		options.sourceType === "video-frame"
			? (options.sourcePath ?? "input/base-cut.mp4")
			: (options.sourcePath ?? "");
	const srcPath = await resolveSafeWorkspacePath(
		options.workspaceDir,
		srcRel,
		["input/", "work/", "output/"],
		true,
	);
	const outPath = await resolveSafeWorkspacePath(
		options.workspaceDir,
		options.out,
		["work/", "output/assets/"],
		false,
	);
	await fs.mkdir(path.dirname(outPath), { recursive: true });

	const innerW = Math.max(64, Math.round((width * (1 - margin * 2)) / 2) * 2);
	const innerH = Math.max(64, Math.round((height * (1 - margin * 2)) / 2) * 2);
	const vf =
		`scale=${innerW}:${innerH}:force_original_aspect_ratio=increase,` +
		`crop=${innerW}:${innerH},` +
		`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=${bg},format=rgba`;

	const ffArgs = ["-y"];
	if (options.sourceType === "video-frame") {
		const t = Math.max(0, Number(options.timeSec) || 0);
		ffArgs.push("-ss", t.toFixed(4));
	}
	ffArgs.push("-i", srcPath, "-frames:v", "1", "-vf", vf, outPath);
	await execFileAsync(options.ffmpegPath, ffArgs, { timeout: 30_000 });
	// Remove any stale region-capture sidecar when overwriting the texture PNG in place.
	await fs.rm(`${outPath}.capture.json`, { force: true }).catch(() => undefined);
	const sha256 = await sha256File(outPath);
	return { outputPath: outPath, sha256, width, height };
}

/**
 * Generates the read-only sandbox CLI helper `input/metal-stage.mjs` inside a
 * project workspace. Does NOT compile native code eagerly on helper write so
 * non-Metal styles never pay compilation overhead.
 */
export async function ensureMetalStageHelperFile(options: {
	workspaceDir: string;
	ffmpegPath: string | null;
	cacheDir?: string;
	/** Optional override for test harnesses simulating GPU helper binaries. */
	binaryPathOverride?: string | null;
}): Promise<string> {
	const helperPath = path.join(options.workspaceDir, "input", "metal-stage.mjs");
	const shaderDir = getMetalStageSourceDir();
	const bundledBinary =
		options.binaryPathOverride !== undefined
			? options.binaryPathOverride
			: getBundledMetalHelperPath();
	const cacheDir = options.cacheDir ?? path.join(os.tmpdir(), "zakistudio-metal-stage-cache");

	const script = `#!/usr/bin/env node
// ZakiStudio Local Metal 3D Stage Helper (read-only)
// Usage:
//   node input/metal-stage.mjs --check
//   node input/metal-stage.mjs --carrier glass-card --rig flip-reveal --material frosted-glass --texture work/card.png --duration 3 --fps 60 --width 1920 --height 1080 --samples 16 --bg "#0D0E12" --out output/assets/card.mp4
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const WORKSPACE = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const ENGINE_VERSION = ${JSON.stringify(METAL_STAGE_ENGINE_VERSION)};
const SHADER_DIR = ${JSON.stringify(shaderDir)};
const REQUIRED_SHADERS = ${JSON.stringify(REQUIRED_SHADERS)};
const BUNDLED_BINARY = ${JSON.stringify(bundledBinary)};
const BIN_CACHE_DIR = ${JSON.stringify(cacheDir)};
const FFMPEG_PATH = ${JSON.stringify(options.ffmpegPath)};
const CARRIERS = ${JSON.stringify(METAL_STAGE_CARRIERS)};
const RIGS = ${JSON.stringify(METAL_STAGE_RIGS)};
const MATERIALS = ${JSON.stringify(METAL_STAGE_MATERIALS)};
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

${serializeSafeWorkspacePathHelper()}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") out.check = true;
    else if (a.startsWith("--")) {
      const k = a.slice(2);
      out[k] = argv[i + 1] ?? "";
      i++;
    }
  }
  return out;
}

async function sha256File(filePath) {
  return createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
}

function buildH264Args(codec) {
  if (codec === "h264_videotoolbox") return ["-c:v", "h264_videotoolbox", "-q:v", "72", "-pix_fmt", "yuv420p"];
  if (codec === "libopenh264") return ["-c:v", "libopenh264", "-b:v", "14M", "-pix_fmt", "yuv420p"];
  return ["-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p"];
}

async function resolveBinary() {
  if (BUNDLED_BINARY && existsSync(BUNDLED_BINARY)) {
    return { binaryPath: BUNDLED_BINARY };
  }
  if (process.platform !== "darwin") {
    return { error: "Metal 3D rendering is only available on macOS (detected " + process.platform + ")." };
  }
  const renderMm = path.join(SHADER_DIR, "host", "render.mm");
  if (!existsSync(renderMm)) {
    return { error: "Missing Metal helper binary and source: " + renderMm };
  }
  const hash = createHash("sha256").update(await fs.readFile(renderMm)).digest("hex").slice(0, 12);
  await fs.mkdir(BIN_CACHE_DIR, { recursive: true });
  const binPath = path.join(BIN_CACHE_DIR, "metal-stage-render-" + process.arch + "-" + hash);
  if (existsSync(binPath)) return { binaryPath: binPath };
  const tmpBin = binPath + ".tmp." + process.pid;
  try {
    await execFileAsync("clang++", ["-std=c++17", "-ObjC++", "-O2", "-fobjc-arc", renderMm, "-framework", "Metal", "-framework", "Foundation", "-framework", "CoreGraphics", "-framework", "ImageIO", "-o", tmpBin]);
    await fs.rename(tmpBin, binPath);
    return { binaryPath: binPath };
  } catch (err) {
    await fs.rm(tmpBin, { force: true }).catch(() => {});
    return { error: "Failed to compile Metal helper: " + String(err) };
  }
}

function normalizeUvRect(raw) {
  if (!raw || typeof raw !== "object") return [0, 0, 1, 1];
  const u0 = Number(raw.u0), v0 = Number(raw.v0), u1 = Number(raw.u1), v1 = Number(raw.v1);
  if (Number.isFinite(u0) && Number.isFinite(v0) && Number.isFinite(u1) && Number.isFinite(v1) &&
      u0 >= 0 && v0 >= 0 && u1 <= 1 && v1 <= 1 && u1 > u0 + 1e-4 && v1 > v0 + 1e-4) {
    return [Math.round(u0 * 10000) / 10000, Math.round(v0 * 10000) / 10000, Math.round(u1 * 10000) / 10000, Math.round(v1 * 10000) / 10000];
  }
  return [0, 0, 1, 1];
}

async function verifyAndCleanCachedFile(cachedFile) {
  const shaFile = cachedFile + ".sha256";
  if (!existsSync(cachedFile)) return false;
  try {
    const st = await fs.lstat(cachedFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
      await fs.rm(cachedFile, { force: true }).catch(() => {});
      await fs.rm(shaFile, { force: true }).catch(() => {});
      return false;
    }
    const expected = (await fs.readFile(shaFile, "utf8")).trim();
    if (!/^[0-9a-f]{64}$/i.test(expected) || (await sha256File(cachedFile)) !== expected) {
      await fs.rm(cachedFile, { force: true }).catch(() => {});
      await fs.rm(shaFile, { force: true }).catch(() => {});
      return false;
    }
    return true;
  } catch {
    await fs.rm(cachedFile, { force: true }).catch(() => {});
    await fs.rm(shaFile, { force: true }).catch(() => {});
    return false;
  }
}

async function writeVerifiedCache(srcFile, cachedFile, sha) {
  const stamp = process.pid + "." + Date.now();
  const tmpCache = cachedFile + ".tmp." + stamp;
  const tmpSha = cachedFile + ".sha256.tmp." + stamp;
  try {
    await fs.copyFile(srcFile, tmpCache);
    await fs.writeFile(tmpSha, sha + "\\n", "utf8");
    await fs.rename(tmpCache, cachedFile);
    await fs.rename(tmpSha, cachedFile + ".sha256");
  } catch {
    await fs.rm(tmpCache, { force: true }).catch(() => {});
    await fs.rm(tmpSha, { force: true }).catch(() => {});
  }
}

async function probeFfmpeg() {
  if (!FFMPEG_PATH) {
    return {
      encoder: { available: false, ffmpegPath: null, codec: null, availableCodecs: [], hasLibx264: false, hasVideoToolbox: false, pixelFormat: "yuv420p", supportsAlpha: false, reason: "FFmpeg executable not found" },
      audioFilters: { available: false, hasAmix: false, hasAlimiter: false, hasApad: false, reason: "FFmpeg executable not found" },
      silentVideoEncode: false, audioMix: false, multiClipBake: false, fullExport: false,
    };
  }
  const availableCodecs = [];
  let audioCodec = null, encoderReason;
  try {
    const { stdout } = await execFileAsync(FFMPEG_PATH, ["-hide_banner", "-encoders"], { timeout: 8000 });
    if (/\\blibx264\\b/.test(stdout)) availableCodecs.push("libx264");
    if (/\\bh264_videotoolbox\\b/.test(stdout)) availableCodecs.push("h264_videotoolbox");
    if (/\\blibopenh264\\b/.test(stdout)) availableCodecs.push("libopenh264");
    if (/\\baac\\b/.test(stdout)) audioCodec = "aac";
    else if (/\\baac_at\\b/.test(stdout)) audioCodec = "aac_at";
  } catch (err) {
    encoderReason = String(err);
  }
  const order = process.platform === "darwin" ? ["h264_videotoolbox", "libx264", "libopenh264"] : ["libx264", "libopenh264", "h264_videotoolbox"];
  const codec = order.find((c) => availableCodecs.includes(c)) || null;
  if (!codec && !encoderReason) encoderReason = "No supported H.264 encoder found";

  let hasAmix = false, hasAlimiter = false, hasApad = false, hasScale = false, hasPad = false, hasConcat = false, filterReason;
  try {
    const { stdout } = await execFileAsync(FFMPEG_PATH, ["-hide_banner", "-filters"], { timeout: 8000 });
    hasAmix = /\\bamix\\b/.test(stdout);
    hasAlimiter = /\\balimiter\\b/.test(stdout);
    hasApad = /\\bapad\\b/.test(stdout);
    hasScale = /\\bscale\\b/.test(stdout);
    hasPad = /\\bpad\\b/.test(stdout);
    hasConcat = /\\bconcat\\b/.test(stdout);
    if (!hasAmix || !hasAlimiter || !hasApad) filterReason = "Missing amix/alimiter/apad audio filters";
  } catch (err) {
    filterReason = String(err);
  }
  const silentVideoEncode = Boolean(codec);
  const audioMix = Boolean(audioCodec && hasAmix && hasAlimiter && hasApad);
  const multiClipBake = Boolean(silentVideoEncode && hasScale && hasPad && hasConcat);
  return {
    encoder: { available: silentVideoEncode, ffmpegPath: FFMPEG_PATH, codec, availableCodecs, hasLibx264: availableCodecs.includes("libx264"), hasVideoToolbox: availableCodecs.includes("h264_videotoolbox"), pixelFormat: "yuv420p", supportsAlpha: false, reason: encoderReason },
    audioFilters: { available: audioMix, hasAmix, hasAlimiter, hasApad, reason: filterReason },
    silentVideoEncode, audioMix, multiClipBake, fullExport: silentVideoEncode && audioMix && multiClipBake,
  };
}

async function probe() {
  const ff = await probeFfmpeg();
  const shadersReady = REQUIRED_SHADERS.every((rel) => existsSync(path.join(SHADER_DIR, rel)));
  const base = {
    platform: process.platform,
    arch: process.arch,
    engineVersion: ENGINE_VERSION,
    carriers: CARRIERS,
    rigs: RIGS,
    materials: MATERIALS,
    shadersReady,
    encoder: ff.encoder,
    audioFilters: ff.audioFilters,
    fallback: "Call ZakiVFX.createFallback3DStage({ container, carrier, rig, material, textureUrl, startSec, endSec, bg, accent }) to keep the same texture, duration, and dark-studio aesthetic without Metal.",
  };
  const bin = await resolveBinary();
  if ("error" in bin) {
    return { ...base, available: false, device: null, reason: bin.error, capabilities: { gpu: false, silentVideoEncode: ff.silentVideoEncode, audioMix: ff.audioMix, multiClipBake: ff.multiClipBake, fullExport: ff.fullExport }, gpu: { available: false, device: null, helperPath: null, reason: bin.error } };
  }
  let gpuAvailable = false, device = null, gpuReason;
  try {
    const checkArgs = shadersReady ? ["--check", "--shader-dir", SHADER_DIR] : ["--check"];
    const { stdout } = await execFileAsync(bin.binaryPath, checkArgs, { timeout: 10000 });
    const p = JSON.parse(stdout.trim());
    gpuAvailable = Boolean(p.available) && p.shadersCompiled !== false;
    device = p.device ?? null;
    if (!gpuAvailable) gpuReason = p.reason || "No Metal GPU device available";
  } catch (err) {
    gpuReason = String(err);
  }
  const shaderReason = shadersReady ? undefined : "Missing Metal shader files";
  const available = gpuAvailable && shadersReady && ff.silentVideoEncode;
  return {
    ...base,
    available,
    device,
    reason: available ? undefined : [gpuReason, shaderReason, ff.encoder.reason].filter(Boolean).join("; "),
    capabilities: { gpu: gpuAvailable && shadersReady, silentVideoEncode: ff.silentVideoEncode, audioMix: ff.audioMix, multiClipBake: ff.multiClipBake, fullExport: ff.fullExport },
    gpu: { available: gpuAvailable, device, helperPath: bin.binaryPath, reason: gpuReason },
  };
}

async function archiveSource(outPath, sourcePath, sha) {
  const outDir = path.dirname(outPath);
  const wsReal = await fs.realpath(WORKSPACE);
  const relOutDir = path.relative(wsReal, outDir).split(path.sep).join("/");
  const ext = path.extname(sourcePath).toLowerCase() || ".png";
  const base = path.basename(sourcePath, ext).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 32) || "source";
  const relTarget = relOutDir + "/sources/" + base + "-" + sha.slice(0, 8) + ext;
  const abs = await assertSafeWorkspacePath(WORKSPACE, relTarget, ["output/assets/", "work/"], { mustExist: false });
  await fs.mkdir(path.dirname(abs), { recursive: true });
  if (path.resolve(sourcePath) !== path.resolve(abs)) {
    await fs.copyFile(sourcePath, abs);
  }
  return "sources/" + path.basename(abs);
}

const args = parseArgs(process.argv.slice(2));
if (args.check) {
  console.log(JSON.stringify(await probe()));
  process.exit(0);
}

const info = await probe();
if (!info.available || !info.gpu.helperPath || !info.encoder.codec || !FFMPEG_PATH) {
  console.error(JSON.stringify({ ok: false, error: info.reason || "Metal or FFmpeg unavailable", fallback: info.fallback }));
  process.exit(2);
}

const carrier = args.carrier || "glass-card";
const rig = args.rig || "flip-reveal";
const material = args.material || "frosted-glass";
if (!CARRIERS.includes(carrier)) throw new Error("Unsupported carrier: " + carrier);
if (!RIGS.includes(rig)) throw new Error("Unsupported rig: " + rig);
if (!MATERIALS.includes(material)) throw new Error("Unsupported material: " + material);

const width = Math.round((Number(args.width) || 1920) / 2) * 2;
const height = Math.round((Number(args.height) || 1080) / 2) * 2;
const duration = Number(args.duration) || 3;
const fps = Math.round(Number(args.fps) || 60);
const samples = Math.round(Number(args.samples) || 16);
const bg = args.bg || "#0D0E12";
const accent = args.accent || "#0D99FF";
const grain = args.grain !== undefined ? Number(args.grain) : 0.25;
let aspect = args.aspect !== undefined ? Number(args.aspect) : 0;

if (width < 320 || width > 3840 || height < 240 || height > 3840) throw new Error("Invalid dimensions");
if (duration < 0.2 || duration > 15) throw new Error("Invalid duration (0.2..15s)");
if (fps < 15 || fps > 60) throw new Error("Invalid fps (15..60)");
if (samples < 1 || samples > 64) throw new Error("Invalid samples (1..64)");
if (!HEX_RE.test(bg) || !HEX_RE.test(accent)) throw new Error("Invalid hex color");
if (!args.out || !args.out.endsWith(".mp4")) throw new Error("--out must end with .mp4");

const outPath = await assertSafeWorkspacePath(WORKSPACE, args.out, ["output/assets/", "work/"], { mustExist: false });
const metaPath = await assertSafeWorkspacePath(WORKSPACE, args.out + ".meta.json", ["output/assets/", "work/"], { mustExist: false });
let existingMeta = null;
try {
  const st = await fs.lstat(metaPath);
  if (st.isFile() && !st.isSymbolicLink()) existingMeta = JSON.parse(await fs.readFile(metaPath, "utf8"));
} catch {}

let texPath = null, texHash = "none", archivedTex = null;
let captureMetadata = null;
let captureSidecarSha256 = null;
let uvRect = [0, 0, 1, 1];
if (args.uv) {
  const parts = String(args.uv).split(",").map(Number);
  if (parts.length === 4) uvRect = normalizeUvRect({ u0: parts[0], v0: parts[1], u1: parts[2], v1: parts[3] });
}
if (args.texture) {
  texPath = await assertSafeWorkspacePath(WORKSPACE, args.texture, ["work/", "input/assets/", "output/"], { mustExist: true, rejectHardlinks: true });
  texHash = await sha256File(texPath);
  let freshSidecar = null, freshSidecarSha = null;
  try {
    const capAbs = await assertSafeWorkspacePath(WORKSPACE, args.texture + ".capture.json", ["work/", "input/assets/", "output/"], { mustExist: true, rejectHardlinks: true });
    const rawCap = await fs.readFile(capAbs, "utf8");
    const parsedCap = JSON.parse(rawCap);
    if (parsedCap && typeof parsedCap === "object") {
      freshSidecar = parsedCap;
      freshSidecarSha = createHash("sha256").update(rawCap, "utf8").digest("hex");
    }
  } catch {}
  let sidecarValid = false;
  if (freshSidecar) {
    const declaredSha = typeof freshSidecar.pngSha256 === "string" ? freshSidecar.pngSha256.trim() : "";
    if (declaredSha) {
      sidecarValid = declaredSha === texHash;
    } else {
      const samePathOverwritten = Boolean(
        existingMeta &&
        existingMeta.sourceTexture === args.texture &&
        existingMeta.textureSha256 &&
        existingMeta.textureSha256 !== texHash &&
        existingMeta.captureSidecarSha256 === freshSidecarSha
      );
      sidecarValid = !samePathOverwritten;
    }
  }
  if (freshSidecar && sidecarValid) {
    captureMetadata = freshSidecar;
    captureSidecarSha256 = freshSidecarSha;
  } else if (existingMeta?.textureSha256 === texHash && existingMeta.captureMetadata) {
    captureMetadata = existingMeta.captureMetadata;
    captureSidecarSha256 = existingMeta.captureSidecarSha256 ?? null;
  }
  if (aspect <= 0 && captureMetadata?.crop?.width > 0 && captureMetadata?.crop?.height > 0) {
    aspect = captureMetadata.crop.width / captureMetadata.crop.height;
  }
  if (!args.uv && captureMetadata?.targetUv) {
    uvRect = normalizeUvRect(captureMetadata.targetUv);
  }
}
let designPath = null, archivedDesign = null;
if (args["design-source"]) {
  designPath = await assertSafeWorkspacePath(WORKSPACE, args["design-source"], ["work/", "input/assets/", "output/"], { mustExist: true, rejectHardlinks: true });
  const dHash = await sha256File(designPath);
  archivedDesign = await archiveSource(outPath, designPath, dHash);
}

const frames = Math.max(1, Math.round(duration * fps));
const cacheKey = createHash("sha256").update(JSON.stringify({ v: ENGINE_VERSION, carrier, rig, material, width, height, durationSec: duration, fps, samples, bg, accent, grain, aspect, uvRect, frames, textureSha256: texHash })).digest("hex").slice(0, 20);
const cachedFile = await assertSafeWorkspacePath(WORKSPACE, "work/metal-cache/" + cacheKey + ".mp4", ["work/"], { mustExist: false });
await fs.mkdir(path.dirname(outPath), { recursive: true });
await fs.mkdir(path.dirname(cachedFile), { recursive: true });
if (texPath) archivedTex = await archiveSource(outPath, texPath, texHash);

const sourceDesignFile = args["design-source"] ?? existingMeta?.sourceDesignFile ?? null;
const finalArchivedDesign = archivedDesign ?? existingMeta?.archivedDesignFile ?? null;
const playbackWindow = args["start-sec"] !== undefined && args["end-sec"] !== undefined
  ? { startSec: Number(args["start-sec"]), endSec: Number(args["end-sec"]) }
  : (existingMeta?.playbackWindow ?? null);

// P1-3: Validate work cache integrity first; if missing/corrupt, reuse intact archived MP4
// at outPath only when its SHA-256 exists and matches existingMeta.outputSha256.
const cacheValid = await verifyAndCleanCachedFile(cachedFile);
let reusedFromArchive = false;
if (!cacheValid && existsSync(outPath) && existingMeta?.cacheKey === cacheKey) {
  try {
    const st = await fs.lstat(outPath);
    if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && typeof existingMeta.outputSha256 === "string" && /^[0-9a-f]{64}$/i.test(existingMeta.outputSha256)) {
      const actualSha = await sha256File(outPath);
      if (existingMeta.outputSha256 === actualSha) {
        reusedFromArchive = true;
        await writeVerifiedCache(outPath, cachedFile, actualSha);
      }
    }
  } catch {}
}

const t0 = Date.now();
if (cacheValid || reusedFromArchive) {
  if (!reusedFromArchive) await fs.copyFile(cachedFile, outPath);
  const outputSha256 = await sha256File(outPath);
  const meta = { engineVersion: ENGINE_VERSION, device: info.device, cacheKey, outputSha256, cached: true, reusedFromArchive, sourceTexture: args.texture || null, archivedTexture: archivedTex ?? existingMeta?.archivedTexture ?? null, sourceDesignFile, archivedDesignFile: finalArchivedDesign, captureMetadata, captureSidecarSha256, textureSha256: texHash, playbackWindow, params: { carrier, rig, material, width, height, durationSec: duration, fps, samples, bg, accent, grain, aspect, uvRect }, frames, totalMs: Date.now() - t0 };
  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));
  console.log(JSON.stringify({ ok: true, out: args.out, ...meta }));
  process.exit(0);
}

const tmpOut = outPath + ".tmp." + Date.now() + ".mp4";
const metalArgs = ["--shader-dir", SHADER_DIR, "--carrier", carrier, "--rig", rig, "--material", material, "--width", String(width), "--height", String(height), "--frames", String(frames), "--samples", String(samples), "--bg", bg, "--accent", accent, "--grain", String(grain)];
if (aspect > 0) metalArgs.push("--aspect", String(aspect));
if (uvRect[0] !== 0 || uvRect[1] !== 0 || uvRect[2] !== 1 || uvRect[3] !== 1) metalArgs.push("--uv", uvRect.join(","));
if (texPath) metalArgs.push("--texture", texPath);

const ffArgs = ["-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", width + "x" + height, "-r", String(fps), "-i", "-", ...buildH264Args(info.encoder.codec), "-movflags", "+faststart", tmpOut];

await new Promise((resolve, reject) => {
  const m = spawn(info.gpu.helperPath, metalArgs, { stdio: ["ignore", "pipe", "pipe"] });
  const f = spawn(FFMPEG_PATH, ffArgs, { stdio: ["pipe", "ignore", "pipe"] });
  let merr = "", ferr = "", mc = null, fc = null;
  m.stdout.pipe(f.stdin);
  m.stderr.on("data", (d) => { merr = (merr + d).slice(-1500); });
  f.stderr.on("data", (d) => { ferr = (ferr + d).slice(-1500); });
  const check = () => {
    if (mc === null || fc === null) return;
    if (mc !== 0) reject(new Error("Metal failed: " + merr));
    else if (fc !== 0) reject(new Error("FFmpeg failed: " + ferr));
    else resolve();
  };
  m.once("error", reject);
  f.once("error", reject);
  f.stdin.on("error", () => {});
  m.once("close", (c) => { mc = c ?? 1; if (mc !== 0) f.stdin.end(); check(); });
  f.once("close", (c) => { fc = c ?? 1; check(); });
}).catch(async (err) => {
  await fs.rm(tmpOut, { force: true }).catch(() => {});
  throw err;
});

await fs.rename(tmpOut, outPath);
const outputSha256 = await sha256File(outPath);
await writeVerifiedCache(outPath, cachedFile, outputSha256);
const meta = { engineVersion: ENGINE_VERSION, device: info.device, cacheKey, outputSha256, cached: false, reusedFromArchive: false, sourceTexture: args.texture || null, archivedTexture: archivedTex, sourceDesignFile, archivedDesignFile: finalArchivedDesign, captureMetadata, captureSidecarSha256, textureSha256: texHash, playbackWindow, params: { carrier, rig, material, width, height, durationSec: duration, fps, samples, bg, accent, grain, aspect, uvRect }, frames, totalMs: Date.now() - t0 };
await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));
console.log(JSON.stringify({ ok: true, out: args.out, ...meta }));
`;
	await fs.writeFile(helperPath, script, "utf8");
	return helperPath;
}
