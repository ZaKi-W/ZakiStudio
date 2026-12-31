import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type VfxH264Encoder = "libx264" | "h264_videotoolbox" | "libopenh264";
export type VfxAacEncoder = "aac" | "aac_at";

export interface VfxFfmpegCapabilities {
	available: boolean;
	ffmpegPath: string | null;
	videoCodec: VfxH264Encoder | null;
	availableVideoCodecs: VfxH264Encoder[];
	hasLibx264: boolean;
	hasVideoToolbox: boolean;
	audioCodec: VfxAacEncoder | null;
	filters: {
		amix: boolean;
		alimiter: boolean;
		apad: boolean;
		scale: boolean;
		pad: boolean;
		concat: boolean;
	};
	/** Capable of encoding silent H.264 MP4 clips (e.g. Metal 3D carrier videos). */
	silentVideoEncode: boolean;
	/** Capable of mixing voice + offline SFX WAV into AAC. */
	audioMix: boolean;
	/** Capable of baking multi-clip timelines with scale/pad/concat filter graph. */
	multiClipBake: boolean;
	/** Capable of full scene export (video + mixed audio + multi-clip bake filters). */
	fullExport: boolean;
	reason?: string;
}

const probeCache = new Map<string, VfxFfmpegCapabilities>();

export function clearFfmpegCapabilityCache(): void {
	probeCache.clear();
}

export function buildH264EncodeArgs(
	codec: VfxH264Encoder,
	profile: "base-cut" | "metal-clip" | "final-export",
): string[] {
	if (codec === "h264_videotoolbox") {
		const qv = profile === "metal-clip" ? "72" : profile === "final-export" ? "68" : "64";
		return ["-c:v", "h264_videotoolbox", "-q:v", qv, "-pix_fmt", "yuv420p"];
	}
	if (codec === "libopenh264") {
		const bitrate = profile === "metal-clip" ? "14M" : "10M";
		return ["-c:v", "libopenh264", "-b:v", bitrate, "-pix_fmt", "yuv420p"];
	}
	const preset = profile === "base-cut" ? "veryfast" : "fast";
	const crf = profile === "metal-clip" ? "16" : "17";
	return ["-c:v", "libx264", "-preset", preset, "-crf", crf, "-pix_fmt", "yuv420p"];
}

export function buildAacEncodeArgs(codec: VfxAacEncoder = "aac"): string[] {
	return ["-c:a", codec, "-b:a", "192k"];
}

export function pickPreferredH264Encoder(
	available: readonly VfxH264Encoder[],
	platform: NodeJS.Platform = process.platform,
): VfxH264Encoder | null {
	const order: VfxH264Encoder[] =
		platform === "darwin"
			? ["h264_videotoolbox", "libx264", "libopenh264"]
			: ["libx264", "libopenh264", "h264_videotoolbox"];
	for (const candidate of order) {
		if (available.includes(candidate)) return candidate;
	}
	return null;
}

/**
 * Probes an FFmpeg binary's actual encoders and filter graph capabilities.
 * Supports LGPL macOS builds (h264_videotoolbox / aac_at) as well as GPL
 * builds (libx264 / aac), reporting silent encode, audio mix, and full export
 * readiness independently.
 */
export async function probeVfxFfmpegCapabilities(
	ffmpegPath?: string | null,
): Promise<VfxFfmpegCapabilities> {
	if (!ffmpegPath) {
		return {
			available: false,
			ffmpegPath: null,
			videoCodec: null,
			availableVideoCodecs: [],
			hasLibx264: false,
			hasVideoToolbox: false,
			audioCodec: null,
			filters: {
				amix: false,
				alimiter: false,
				apad: false,
				scale: false,
				pad: false,
				concat: false,
			},
			silentVideoEncode: false,
			audioMix: false,
			multiClipBake: false,
			fullExport: false,
			reason: "FFmpeg executable not found",
		};
	}

	const cached = probeCache.get(ffmpegPath);
	if (cached) return cached;

	const availableVideoCodecs: VfxH264Encoder[] = [];
	let audioCodec: VfxAacEncoder | null = null;
	const reasons: string[] = [];

	try {
		const rawEnc = (await execFileAsync(ffmpegPath, ["-hide_banner", "-encoders"], {
			timeout: 8000,
		})) as string | { stdout?: string };
		const stdout = typeof rawEnc === "string" ? rawEnc : (rawEnc?.stdout ?? "");
		if (/\blibx264\b/.test(stdout)) availableVideoCodecs.push("libx264");
		if (/\bh264_videotoolbox\b/.test(stdout)) availableVideoCodecs.push("h264_videotoolbox");
		if (/\blibopenh264\b/.test(stdout)) availableVideoCodecs.push("libopenh264");
		if (/\baac\b/.test(stdout)) audioCodec = "aac";
		else if (/\baac_at\b/.test(stdout)) audioCodec = "aac_at";
	} catch (error) {
		reasons.push(
			`Failed to probe FFmpeg encoders: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const filters = {
		amix: false,
		alimiter: false,
		apad: false,
		scale: false,
		pad: false,
		concat: false,
	};
	try {
		const rawFlt = (await execFileAsync(ffmpegPath, ["-hide_banner", "-filters"], {
			timeout: 8000,
		})) as string | { stdout?: string };
		const stdout = typeof rawFlt === "string" ? rawFlt : (rawFlt?.stdout ?? "");
		filters.amix = /\bamix\b/.test(stdout);
		filters.alimiter = /\balimiter\b/.test(stdout);
		filters.apad = /\bapad\b/.test(stdout);
		filters.scale = /\bscale\b/.test(stdout);
		filters.pad = /\bpad\b/.test(stdout);
		filters.concat = /\bconcat\b/.test(stdout);
	} catch (error) {
		reasons.push(
			`Failed to probe FFmpeg filters: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const videoCodec = pickPreferredH264Encoder(availableVideoCodecs);
	const silentVideoEncode = videoCodec !== null;
	if (!silentVideoEncode) {
		reasons.push(
			"No supported H.264 encoder found (need h264_videotoolbox, libx264, or libopenh264)",
		);
	}
	const audioMix = Boolean(audioCodec && filters.amix && filters.alimiter && filters.apad);
	if (!audioMix && reasons.length === 0) {
		reasons.push(
			`Audio mix incomplete (audioCodec=${audioCodec ?? "none"}, amix=${filters.amix}, alimiter=${filters.alimiter}, apad=${filters.apad})`,
		);
	}
	const multiClipBake = Boolean(
		silentVideoEncode && filters.scale && filters.pad && filters.concat,
	);
	if (!multiClipBake && reasons.length === 0) {
		reasons.push(
			`Multi-clip bake filters incomplete (scale=${filters.scale}, pad=${filters.pad}, concat=${filters.concat})`,
		);
	}
	const fullExport = silentVideoEncode && audioMix && multiClipBake;

	const result: VfxFfmpegCapabilities = {
		available: silentVideoEncode,
		ffmpegPath,
		videoCodec,
		availableVideoCodecs,
		hasLibx264: availableVideoCodecs.includes("libx264"),
		hasVideoToolbox: availableVideoCodecs.includes("h264_videotoolbox"),
		audioCodec,
		filters,
		silentVideoEncode,
		audioMix,
		multiClipBake,
		fullExport,
		reason: reasons.length > 0 ? reasons.join("; ") : undefined,
	};
	probeCache.set(ffmpegPath, result);
	return result;
}

/**
 * Parses video metadata from `ffmpeg -i <file>` stderr as a fallback when
 * `ffprobe` is not installed alongside `ffmpeg`, avoiding blind 30fps fallback.
 */
export function parseFfmpegProbeStderr(stderr: string): {
	durationSec: number;
	width: number;
	height: number;
	fps: number;
	fpsRational?: string;
	hasAudio: boolean;
} {
	let durationSec = 0;
	const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
	if (durMatch) {
		durationSec =
			Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number.parseFloat(durMatch[3]);
	}
	let width = 1920;
	let height = 1080;
	let fps = 30;
	let fpsRational: string | undefined;
	const videoLine = stderr.split("\n").find((line) => /Stream #\d+:\d+.*Video:/i.test(line));
	if (videoLine) {
		const sizeMatch = videoLine.match(/,\s*(\d{2,5})x(\d{2,5})\b/);
		if (sizeMatch) {
			width = Number(sizeMatch[1]) || 1920;
			height = Number(sizeMatch[2]) || 1080;
		}
		const fpsMatch = videoLine.match(/,\s*(\d+(?:\.\d+)?)\s*(?:fps|tbr)\b/);
		if (fpsMatch) {
			const val = Number.parseFloat(fpsMatch[1]);
			if (Number.isFinite(val) && val > 0 && val <= 240) {
				fps = Math.round(val * 10000) / 10000;
				if (Math.abs(val - 23.976) < 0.02) fpsRational = "24000/1001";
				else if (Math.abs(val - 29.97) < 0.02) fpsRational = "30000/1001";
				else if (Math.abs(val - 59.94) < 0.02) fpsRational = "60000/1001";
				else if (Number.isInteger(val)) fpsRational = `${val}/1`;
			}
		}
	}
	const hasAudio = /Stream #\d+:\d+.*Audio:/i.test(stderr);
	return { durationSec, width, height, fps, fpsRational, hasAudio };
}
