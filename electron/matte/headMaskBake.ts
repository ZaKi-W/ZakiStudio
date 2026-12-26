// Extract tracking samples and composite packed H.264 or raw RGBA head masks with FFmpeg.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isExecutableFile, resolveFfmpeg } from "../media/audioPeaks";

export interface HeadMaskCropRoi {
	/** Offset X in full source video pixels (even). */
	x: number;
	/** Offset Y in full source video pixels (even). */
	y: number;
	/** Target overlay width in full source video pixels (even). */
	w: number;
	/** Target overlay height in full source video pixels (even). */
	h: number;
	/** Full source video width. */
	videoW: number;
	/** Full source video height. */
	videoH: number;
}

export interface HeadMaskBakeSegment {
	/** Source timestamp in seconds where this kept segment begins. */
	startSec: number;
	/** Exact duration in seconds (frame-aligned to `fps`). */
	durationSec: number;
}

export interface StartHeadMaskBakeRequest {
	sourcePath: string;
	mattePath?: string | null;
	width: number;
	height: number;
	fps: number;
	/** Optional tight bounding box around the tracked head for native-res partial overlay. */
	crop?: HeadMaskCropRoi | null;
	/**
	 * Optional list of kept source segments to bake & concatenate instead of decoding
	 * the entire raw recording (e.g. baking only 54s of kept clips from a 3-minute source).
	 */
	segments?: HeadMaskBakeSegment[] | null;
	/** Set false for silent targets. Otherwise segmented bakes check the actual source streams. */
	hasAudio?: boolean;
	/**
	 * `"h264-packed"`: Annex-B H.264 stream with RGB in left half and Alpha in right half
	 * of each frame.
	 * `"rawvideo"` (default): raw bottom-up RGBA frames.
	 */
	inputFormat?: "rawvideo" | "h264-packed";
}

export interface StartHeadMaskBakeResult {
	sessionId: string;
	bakedVideoPath: string;
	bakedMattePath: string | null;
}

export interface WriteHeadMaskFrameResult {
	/** True when FFmpeg has already finished cleanly (e.g. source reached EOF via shortest). */
	done: boolean;
}

export interface FinishHeadMaskBakeResult {
	bakedVideoPath: string;
	bakedMattePath: string | null;
}

export interface ExtractSampleFramesRequest {
	sourcePath: string;
	fps?: number;
	maxWidth?: number;
}

export interface ExtractSampleFramesResult {
	frames: Uint8Array[];
	fps: number;
	videoWidth: number;
	videoHeight: number;
	durationSec: number;
}

/**
 * Split a concatenated MJPEG stream into individual JPEG buffers (SOI 0xFFD8 .. EOI 0xFFD9).
 */
export function splitMjpegFrames(buffer: Buffer): Uint8Array[] {
	const frames: Uint8Array[] = [];
	let start = -1;
	for (let i = 0; i < buffer.length - 1; i++) {
		if (buffer[i] === 0xff && buffer[i + 1] === 0xd8) {
			if (start === -1) start = i;
		} else if (buffer[i] === 0xff && buffer[i + 1] === 0xd9 && start !== -1) {
			frames.push(new Uint8Array(buffer.subarray(start, i + 2)));
			start = -1;
		}
	}
	return frames;
}

function parseMediaMetaFromStderr(stderr: string): {
	videoWidth: number;
	videoHeight: number;
	durationSec: number;
} {
	let durationSec = 0;
	const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
	if (durMatch) {
		durationSec =
			Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number.parseFloat(durMatch[3]);
	}
	let videoWidth = 1280;
	let videoHeight = 720;
	const videoLine = stderr.match(/Stream #\d+:\d+[^\n]*?Video:[^\n]+/);
	if (videoLine) {
		const resMatch = videoLine[0].match(/,\s*(\d{2,5})x(\d{2,5})(?:[\s,[]|$)/);
		if (resMatch) {
			videoWidth = Number(resMatch[1]);
			videoHeight = Number(resMatch[2]);
		}
	}
	return { videoWidth, videoHeight, durationSec };
}

export function buildHeadMaskBakeArgs(options: {
	sourcePath: string;
	mattePath?: string | null;
	width: number;
	height: number;
	fps: number;
	bakedVideoPath: string;
	bakedMattePath: string | null;
	crop?: HeadMaskCropRoi | null;
	segments?: HeadMaskBakeSegment[] | null;
	hasAudio?: boolean;
	inputFormat?: "rawvideo" | "h264-packed";
	platform?: NodeJS.Platform;
}): string[] {
	const fps = Math.max(10, Math.min(60, Math.round(options.fps || 30)));
	const width = Math.max(64, Math.round(options.width / 2) * 2);
	const height = Math.max(64, Math.round(options.height / 2) * 2);
	const useVideoToolbox = (options.platform ?? process.platform) === "darwin";
	const crop = options.crop ?? null;
	const isPackedH264 = options.inputFormat === "h264-packed";
	const useSegments =
		!options.mattePath && Array.isArray(options.segments) && options.segments.length > 0;
	const segments = useSegments ? options.segments! : [];
	const hasAudio = options.hasAudio ?? true;

	const videoEncodeArgs = useVideoToolbox
		? [
				"-c:v",
				"h264_videotoolbox",
				"-profile:v",
				"high",
				"-bf",
				"0",
				"-prio_speed",
				"1",
				"-b:v",
				"30M",
				"-pix_fmt",
				"yuv420p",
			]
		: ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p"];

	const matteEncodeArgs = useVideoToolbox
		? [
				"-c:v",
				"h264_videotoolbox",
				"-bf",
				"0",
				"-prio_speed",
				"1",
				"-b:v",
				"8M",
				"-pix_fmt",
				"yuv420p",
			]
		: ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "14", "-pix_fmt", "yuv420p"];

	const args: string[] = ["-y"];
	let maskInputIdx = 1;

	if (useSegments) {
		for (const seg of segments) {
			if (useVideoToolbox) {
				args.push("-hwaccel", "videotoolbox");
			}
			args.push(
				"-ss",
				seg.startSec.toFixed(6),
				"-t",
				seg.durationSec.toFixed(6),
				"-i",
				options.sourcePath,
			);
		}
		maskInputIdx = segments.length;
	} else {
		if (useVideoToolbox) {
			args.push("-hwaccel", "videotoolbox");
		}
		args.push("-i", options.sourcePath);
	}

	if (isPackedH264) {
		args.push("-r", String(fps), "-f", "h264", "-i", "-");
	} else {
		args.push(
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgba",
			"-s",
			`${width}x${height}`,
			"-r",
			String(fps),
			"-i",
			"-",
		);
	}

	const needsRoiScale = crop !== null && (crop.w !== width || crop.h !== height);
	const roiScaleFilter = needsRoiScale && crop ? `,scale=${crop.w}:${crop.h}:flags=bicubic` : "";
	const maskPrepSteps = isPackedH264
		? [
				`[${maskInputIdx}:v]split=2[pl][pr]`,
				"[pl]crop=iw/2:ih:0:0,format=rgba[prgb]",
				"[pr]crop=iw/2:ih:iw/2:0,format=gray[pa]",
				`[prgb][pa]alphamerge${roiScaleFilter}[masksrc]`,
			]
		: [`[${maskInputIdx}:v]vflip${roiScaleFilter}[masksrc]`];

	if (options.mattePath && options.bakedMattePath) {
		args.push("-i", options.mattePath);
		const filterComplex = crop
			? [
					...maskPrepSteps,
					"[masksrc]split=2[m1][m2]",
					`[0:v][m1]overlay=x=${crop.x}:y=${crop.y}:shortest=1:format=auto:alpha=premultiplied,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]`,
					`[m2]alphaextract,format=gray,pad=${crop.videoW}:${crop.videoH}:${crop.x}:${crop.y}:color=black,fps=${fps}[ma]`,
					`[2:v]fps=${fps}[m2fps]`,
					"[ma][m2fps]scale2ref=iw:ih:flags=bicubic[mas][mbase]",
					"[mbase]format=gray[mbaseg]",
					"[mbaseg][mas]blend=all_mode=lighten:shortest=1,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[mout]",
				].join(";")
			: [
					...maskPrepSteps,
					"[masksrc]split=2[m1][m2]",
					"[m1][0:v]scale2ref=iw:ih:flags=bicubic[mask][base]",
					"[base][mask]overlay=0:0:shortest=1:format=auto:alpha=premultiplied,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]",
					`[m2]alphaextract,format=gray,fps=${fps}[ma]`,
					`[2:v]fps=${fps}[m2fps]`,
					"[ma][m2fps]scale2ref=iw:ih:flags=bicubic[mas][mbase]",
					"[mbase]format=gray[mbaseg]",
					"[mbaseg][mas]blend=all_mode=lighten:shortest=1,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[mout]",
				].join(";");
		args.push(
			"-filter_complex",
			filterComplex,
			"-map",
			"[vout]",
			"-map",
			"0:a?",
			...videoEncodeArgs,
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-shortest",
			options.bakedVideoPath,
			"-map",
			"[mout]",
			"-an",
			...matteEncodeArgs,
			"-shortest",
			options.bakedMattePath,
		);
	} else if (useSegments) {
		const segSteps: string[] = [];
		const audioMapArgs = hasAudio ? ["-map", "[basea]", "-c:a", "aac", "-b:a", "192k"] : ["-an"];

		if (segments.length === 1) {
			const dur = segments[0].durationSec.toFixed(6);
			segSteps.push(`[0:v]fps=${fps},trim=duration=${dur},setpts=PTS-STARTPTS[basev]`);
			if (hasAudio) {
				segSteps.push(`[0:a]atrim=duration=${dur},asetpts=PTS-STARTPTS[basea]`);
			}
		} else {
			const concatInputs: string[] = [];
			for (let i = 0; i < segments.length; i++) {
				const dur = segments[i].durationSec.toFixed(6);
				segSteps.push(`[${i}:v]fps=${fps},trim=duration=${dur},setpts=PTS-STARTPTS[sv${i}]`);
				if (hasAudio) {
					segSteps.push(`[${i}:a]atrim=duration=${dur},asetpts=PTS-STARTPTS[sa${i}]`);
					concatInputs.push(`[sv${i}][sa${i}]`);
				} else {
					concatInputs.push(`[sv${i}]`);
				}
			}
			if (hasAudio) {
				segSteps.push(`${concatInputs.join("")}concat=n=${segments.length}:v=1:a=1[basev][basea]`);
			} else {
				segSteps.push(`${concatInputs.join("")}concat=n=${segments.length}:v=1:a=0[basev]`);
			}
		}

		const overlaySteps = crop
			? [
					...segSteps,
					...maskPrepSteps,
					`[basev][masksrc]overlay=x=${crop.x}:y=${crop.y}:shortest=1:format=auto:alpha=premultiplied,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]`,
				]
			: [
					...segSteps,
					...maskPrepSteps,
					"[masksrc][basev]scale2ref=iw:ih:flags=bicubic[mask][base]",
					"[base][mask]overlay=0:0:shortest=1:format=auto:alpha=premultiplied,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]",
				];
		args.push(
			"-filter_complex",
			overlaySteps.join(";"),
			"-map",
			"[vout]",
			...audioMapArgs,
			...videoEncodeArgs,
			"-shortest",
			options.bakedVideoPath,
		);
	} else {
		const filterComplex = crop
			? [
					...maskPrepSteps,
					`[0:v][masksrc]overlay=x=${crop.x}:y=${crop.y}:shortest=1:format=auto:alpha=premultiplied,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]`,
				].join(";")
			: [
					...maskPrepSteps,
					"[masksrc][0:v]scale2ref=iw:ih:flags=bicubic[mask][base]",
					"[base][mask]overlay=0:0:shortest=1:format=auto:alpha=premultiplied,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vout]",
				].join(";");
		args.push(
			"-filter_complex",
			filterComplex,
			"-map",
			"[vout]",
			"-map",
			"0:a?",
			...videoEncodeArgs,
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-shortest",
			options.bakedVideoPath,
		);
	}

	return args;
}

interface BakeSession {
	id: string;
	tempDir: string;
	bakedVideoPath: string;
	bakedMattePath: string | null;
	proc: ChildProcess;
	closed: Promise<void>;
	exitCode: number | null;
	exited: boolean;
	stderr: string;
	aborted: boolean;
}

const sessions = new Map<string, BakeSession>();
const completedTempDirs = new Map<string, string>();

export function resolveHeadMaskFfmpeg(): string {
	return (
		resolveFfmpeg() ??
		[
			process.env.FFMPEG_PATH,
			"/opt/homebrew/bin/ffmpeg",
			"/usr/local/bin/ffmpeg",
			"/usr/bin/ffmpeg",
		].find((candidate): candidate is string => !!candidate && isExecutableFile(candidate)) ??
		"ffmpeg"
	);
}

/** Decode low-resolution JPEG samples for face tracking in one sequential pass. */
export async function extractFaceTrackSampleFrames(
	request: ExtractSampleFramesRequest,
): Promise<ExtractSampleFramesResult> {
	const ffmpegPath = resolveHeadMaskFfmpeg();
	const fps = Math.max(4, Math.min(20, Math.round(request.fps ?? 8)));
	const maxWidth = Math.max(160, Math.min(640, Math.round(request.maxWidth ?? 256)));

	return new Promise<ExtractSampleFramesResult>((resolve, reject) => {
		const ffArgs: string[] = [];
		if (process.platform === "darwin") {
			ffArgs.push("-hwaccel", "videotoolbox");
		}
		ffArgs.push(
			"-i",
			request.sourcePath,
			"-vf",
			`fps=${fps},scale='min(${maxWidth},iw)':-2`,
			"-f",
			"image2pipe",
			"-vcodec",
			"mjpeg",
			"-q:v",
			"9",
			"-",
		);
		const proc = spawn(ffmpegPath, ffArgs, {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		const stdoutChunks: Buffer[] = [];
		let stderr = "";

		proc.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-8000);
		});

		proc.on("error", reject);
		proc.on("close", (code) => {
			if (code !== 0) {
				reject(new Error(`FFmpeg sample extraction exited ${code}: ${stderr.trim()}`));
				return;
			}
			const combined = Buffer.concat(stdoutChunks);
			const frames = splitMjpegFrames(combined);
			const meta = parseMediaMetaFromStderr(stderr);
			resolve({
				frames,
				fps,
				videoWidth: meta.videoWidth,
				videoHeight: meta.videoHeight,
				durationSec: meta.durationSec > 0 ? meta.durationSec : frames.length / fps,
			});
		});
	});
}

export function hasAudioStream(stderr: string): boolean {
	return /^\s*Stream #0:\d+[^\r\n]*?: Audio:/m.test(stderr);
}

// The packaged app ships FFmpeg without requiring ffprobe. Copy zero seconds
// to list streams without decoding the recording. Optional maps only work on
// outputs, so the concat filter needs a confirmed audio stream beforehand.
async function probeSegmentAudio(ffmpegPath: string, sourcePath: string): Promise<boolean> {
	const { stderr } = await promisify(execFile)(
		ffmpegPath,
		[
			"-nostdin",
			"-hide_banner",
			"-i",
			sourcePath,
			"-map",
			"0:v:0",
			"-map",
			"0:a:0?",
			"-t",
			"0",
			"-c",
			"copy",
			"-f",
			"null",
			"-",
		],
		{ windowsHide: true, timeout: 15000 },
	);
	return hasAudioStream(stderr);
}

export async function startHeadMaskBake(
	request: StartHeadMaskBakeRequest,
): Promise<StartHeadMaskBakeResult> {
	const ffmpegPath = resolveHeadMaskFfmpeg();

	const hasAudio =
		request.hasAudio !== false &&
		!request.mattePath &&
		Boolean(request.segments?.length) &&
		(await probeSegmentAudio(ffmpegPath, request.sourcePath));

	const sessionId = crypto.randomUUID();
	const tempDir = path.join(os.tmpdir(), "zakistudio-headmask-bake", sessionId);
	await fs.mkdir(tempDir, { recursive: true });

	const bakedVideoPath = path.join(tempDir, "baked-camera.mp4");
	const bakedMattePath = request.mattePath ? path.join(tempDir, "baked-matte.mp4") : null;

	const args = buildHeadMaskBakeArgs({
		sourcePath: request.sourcePath,
		mattePath: request.mattePath,
		width: request.width,
		height: request.height,
		fps: request.fps,
		crop: request.crop,
		segments: request.segments,
		hasAudio,
		inputFormat: request.inputFormat,
		bakedVideoPath,
		bakedMattePath,
	});

	const proc = spawn(ffmpegPath, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
	const session: BakeSession = {
		id: sessionId,
		tempDir,
		bakedVideoPath,
		bakedMattePath,
		proc,
		stderr: "",
		exitCode: null,
		exited: false,
		aborted: false,
		closed: Promise.resolve(),
	};

	proc.stdin?.on("error", () => {
		// Handled cleanly via session.closed / writeHeadMaskBakeFrame.
	});

	proc.stderr?.setEncoding("utf8");
	proc.stderr?.on("data", (chunk: string) => {
		session.stderr = (session.stderr + chunk).slice(-4000);
	});

	session.closed = new Promise<void>((resolve, reject) => {
		proc.on("error", (err) => {
			session.exited = true;
			reject(err);
		});
		proc.on("close", (code) => {
			session.exited = true;
			session.exitCode = code;
			if (session.aborted) {
				resolve();
			} else if (code === 0) {
				resolve();
			} else {
				reject(new Error(`Head mask FFmpeg bake exited ${code}: ${session.stderr.trim()}`));
			}
		});
	});
	session.closed.catch(() => undefined);

	sessions.set(sessionId, session);
	return { sessionId, bakedVideoPath, bakedMattePath };
}

function toBuffer(data: Uint8Array | ArrayBuffer): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (ArrayBuffer.isView(data)) {
		return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	}
	return Buffer.from(data);
}

export async function writeHeadMaskBakeFrame(
	sessionId: string,
	rawRgbaChunk: Uint8Array | ArrayBuffer,
): Promise<WriteHeadMaskFrameResult> {
	const session = sessions.get(sessionId);
	if (!session) throw new Error(`Unknown head mask bake session: ${sessionId}`);
	if (session.aborted) return { done: true };

	if (session.exited) {
		if (session.exitCode === 0) return { done: true };
		throw new Error(
			`Head mask FFmpeg bake exited ${session.exitCode}: ${session.stderr.trim() || "unknown error"}`,
		);
	}

	const stdin = session.proc.stdin;
	if (!stdin || stdin.destroyed || stdin.writableEnded) {
		await session.closed;
		return { done: true };
	}

	const buf = toBuffer(rawRgbaChunk);
	return new Promise<WriteHeadMaskFrameResult>((resolve, reject) => {
		let settled = false;
		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			stdin.off("drain", onDrain);
			stdin.off("error", onError);
			stdin.off("close", onClose);
			if (!err) {
				resolve({ done: false });
				return;
			}
			void session.closed.then(
				() => resolve({ done: true }),
				(closeErr) => reject(closeErr),
			);
		};

		const onDrain = () => finish();
		const onError = (err: Error) => finish(err);
		const onClose = () => {
			if (settled) return;
			settled = true;
			stdin.off("drain", onDrain);
			stdin.off("error", onError);
			void session.closed.then(
				() => resolve({ done: true }),
				(closeErr) => reject(closeErr),
			);
		};

		stdin.once("error", onError);
		stdin.once("close", onClose);

		const ok = stdin.write(buf, (writeErr) => {
			if (writeErr) finish(writeErr);
		});
		if (ok) {
			setImmediate(() => finish());
		} else {
			stdin.once("drain", onDrain);
		}
	});
}

export async function finishHeadMaskBake(
	sessionId: string,
	abort = false,
): Promise<FinishHeadMaskBakeResult> {
	const session = sessions.get(sessionId);
	if (!session) throw new Error(`Unknown head mask bake session: ${sessionId}`);
	sessions.delete(sessionId);

	if (abort) {
		session.aborted = true;
		try {
			session.proc.stdin?.destroy();
			session.proc.kill("SIGKILL");
		} catch {
			// ignore kill errors
		}
		await session.closed.catch(() => undefined);
		await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => undefined);
		return { bakedVideoPath: session.bakedVideoPath, bakedMattePath: session.bakedMattePath };
	}

	try {
		if (session.proc.stdin && !session.proc.stdin.destroyed && !session.proc.stdin.writableEnded) {
			session.proc.stdin.end();
		}
		await session.closed;
	} catch (err) {
		await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => undefined);
		throw err;
	}

	completedTempDirs.set(sessionId, session.tempDir);
	return {
		bakedVideoPath: session.bakedVideoPath,
		bakedMattePath: session.bakedMattePath,
	};
}

export async function cleanupHeadMaskBake(sessionId: string): Promise<void> {
	const active = sessions.get(sessionId);
	if (active) {
		await finishHeadMaskBake(sessionId, true);
		return;
	}
	const tempDir = completedTempDirs.get(sessionId);
	if (tempDir) {
		completedTempDirs.delete(sessionId);
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
	}
}
