// Lightweight ffmpeg-backed frame & audio extractor so AI agents can visually
// inspect the actual video footage (and hear vocal tone/pacing on audio-capable
// models like gpt-6.3-astra) without leaving temp files on disk.

import { spawn } from "node:child_process";
import { isExecutableFile, resolveFfmpeg } from "../media/audioPeaks";

export interface ExtractedVideoFrame {
	timestampSec: number;
	dataUrl: string;
}

// Prefer the packaged binary, retaining standalone installations for development.
function findFfmpeg(): string {
	return (
		resolveFfmpeg() ??
		[process.env.FFMPEG_PATH, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find(
			(path): path is string => !!path && isExecutableFile(path),
		) ??
		"ffmpeg"
	);
}

function runFfmpegBuffer(ffmpegPath: string, args: string[], timeoutMs = 15_000): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const proc = spawn(ffmpegPath, args, {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const chunks: Buffer[] = [];
		const errChunks: string[] = [];
		const timer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Ignore kill errors
			}
			reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		proc.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			errChunks.push(chunk);
			if (errChunks.length > 20) errChunks.shift();
		});
		proc.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		proc.on("close", (code) => {
			clearTimeout(timer);
			const buf = Buffer.concat(chunks);
			if (code === 0 && buf.length > 0) {
				resolve(buf);
			} else {
				reject(
					new Error(
						`ffmpeg exited with code ${code ?? "null"}: ${errChunks.join("").trim().slice(-240)}`,
					),
				);
			}
		});
	});
}

/**
 * Picks up to `maxFrames` timestamps evenly across `durationSec` when the caller
 * doesn't specify explicit timestamps.
 */
export function resolveSampleTimestamps(
	durationSec: number,
	requested?: number[],
	maxFrames = 6,
): number[] {
	const limit = Math.max(1, Math.min(8, maxFrames));
	const safeDur = Math.max(0.2, durationSec);
	if (requested && requested.length > 0) {
		return requested
			.slice(0, limit)
			.map((t) => Math.max(0, Math.min(safeDur - 0.05, Number(t) || 0)));
	}
	if (limit === 1 || safeDur < 1) return [Number((safeDur * 0.25).toFixed(2))];
	const out: number[] = [];
	for (let i = 0; i < limit; i += 1) {
		const frac = (i + 0.5) / limit;
		out.push(Number((safeDur * frac).toFixed(2)));
	}
	return out;
}

/**
 * Extracts JPEG keyframes at the requested timestamps as `data:image/jpeg;base64,...`
 * URLs (scaled to 960px wide so payloads stay fast and crisp).
 */
export async function extractVideoFrames(
	videoPath: string,
	durationSec: number,
	options?: { timestampsSec?: number[]; maxFrames?: number },
): Promise<{ frames: ExtractedVideoFrame[]; error?: string }> {
	const ffmpegPath = findFfmpeg();
	const timestamps = resolveSampleTimestamps(
		durationSec,
		options?.timestampsSec,
		options?.maxFrames ?? 6,
	);
	const frames: ExtractedVideoFrame[] = [];
	for (const ts of timestamps) {
		try {
			const buf = await runFfmpegBuffer(ffmpegPath, [
				"-hide_banner",
				"-loglevel",
				"error",
				"-ss",
				ts.toFixed(2),
				"-i",
				videoPath,
				"-frames:v",
				"1",
				"-vf",
				"scale=960:-2",
				"-q:v",
				"4",
				"-f",
				"image2pipe",
				"-vcodec",
				"mjpeg",
				"pipe:1",
			]);
			frames.push({
				timestampSec: ts,
				dataUrl: `data:image/jpeg;base64,${buf.toString("base64")}`,
			});
		} catch {
			// Skip individual unreadable frames so partial extraction still succeeds.
		}
	}
	if (frames.length === 0) {
		return { frames: [], error: `Could not extract frames from ${videoPath}` };
	}
	return { frames };
}

/**
 * Extracts a compact mono 16kHz MP3 audio clip (up to 90s) for audio-capable
 * models such as `gpt-6.3-astra`.
 */
export async function extractVideoAudioDataUrl(
	videoPath: string,
	maxDurationSec = 90,
): Promise<string | null> {
	const ffmpegPath = findFfmpeg();
	try {
		const buf = await runFfmpegBuffer(
			ffmpegPath,
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-i",
				videoPath,
				"-t",
				String(maxDurationSec),
				"-vn",
				"-ac",
				"1",
				"-ar",
				"16000",
				"-b:a",
				"48k",
				"-f",
				"mp3",
				"pipe:1",
			],
			20_000,
		);
		// Guard against oversized audio payloads (> 3 MB)
		if (buf.length === 0 || buf.length > 3 * 1024 * 1024) return null;
		return `data:audio/mpeg;base64,${buf.toString("base64")}`;
	} catch {
		return null;
	}
}
