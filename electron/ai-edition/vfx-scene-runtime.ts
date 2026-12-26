// Real-time VFX Scene Runtime + Offscreen Electron Frame Exporter.
//
// 1. `VFX_SCENE_RUNTIME_JS` is written into `<workspace>/input/scene-runtime.js`
//    so AI-authored `output/scene.html` scenes get rock-solid, zero-boilerplate:
//      - `<video id="base-video">` binding from `?video=...`
//      - Bidirectional host <-> iframe sync (`play`, `pause`, `seek`, `setMuted`, `timeupdate`)
//      - Deterministic `window.__zakiSeekAndRender(t)` for frame-exact MP4 export
//      - Easing & timeline helpers (`ZakiVFX.ease`, `ZakiVFX.progress`, `ZakiVFX.sfx`)
// 2. `exportVfxSceneToMp4` renders any archived `scene.html` into a broadcast-grade
//    H.264/AAC MP4 ONLY when the user clicks "Export", using an offscreen
//    BrowserWindow + `capturePage()` piped straight into FFmpeg (no temp PNGs on disk).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow } from "electron";
import { type FrameProbe, frameLuma } from "./vfx-frame-analysis";

export const VFX_SCENE_RUNTIME_JS = `/* ZakiStudio Real-Time VFX Scene Runtime (read-only helper) */
(function () {
	const params = new URLSearchParams(window.location.search);
	const videoUrl = params.get("video") || "../input/base-cut.mp4";
	const mode = params.get("mode") || "preview";
	const metaDuration = Number(params.get("duration") || "0") || 0;
	const metaWidth = Number(params.get("width") || "1920") || 1920;
	const metaHeight = Number(params.get("height") || "1080") || 1080;

	let videoEl = null;
	const frameCallbacks = [];
	let rafId = null;
	let lastReportedTime = -1;
	let audioCtx = null;
	const firedSfxKeys = new Set();

	const ease = {
		clamp(v, min = 0, max = 1) {
			return Math.min(max, Math.max(min, v));
		},
		lerp(a, b, t) {
			return a + (b - a) * t;
		},
		outCubic(t) {
			const x = ease.clamp(t);
			return 1 - Math.pow(1 - x, 3);
		},
		inOutCubic(t) {
			const x = ease.clamp(t);
			return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
		},
		outExpo(t) {
			const x = ease.clamp(t);
			return x === 1 ? 1 : 1 - Math.pow(2, -10 * x);
		},
		outBack(t) {
			const x = ease.clamp(t);
			const c1 = 1.70158;
			const c3 = c1 + 1;
			return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
		},
		progress(t, start, end) {
			if (end <= start) return t >= start ? 1 : 0;
			return ease.clamp((t - start) / (end - start));
		},
		envelope(t, start, end, enterSec = 0.45, exitSec = 0.35) {
			if (t < start || t > end) return 0;
			const enter = enterSec > 0 ? ease.outExpo((t - start) / enterSec) : 1;
			const exit = exitSec > 0 ? ease.outCubic((end - t) / exitSec) : 1;
			return Math.min(enter, exit);
		},
	};

	function ensureAudioCtx() {
		if (mode === "export") return null;
		if (!audioCtx && typeof AudioContext !== "undefined") {
			try {
				audioCtx = new AudioContext();
			} catch {
				return null;
			}
		}
		if (audioCtx && audioCtx.state === "suspended") {
			audioCtx.resume().catch(() => {});
		}
		return audioCtx;
	}

	// Lightweight synthesized SFX for live preview (never overpowers voice).
	const sfx = {
		trigger(key, kind = "pop", volume = 0.16) {
			if (mode === "export" || firedSfxKeys.has(key)) return;
			if (!videoEl || videoEl.paused || videoEl.muted) return;
			const ctx = ensureAudioCtx();
			if (!ctx) return;
			firedSfxKeys.add(key);
			const now = ctx.currentTime;
			const gain = ctx.createGain();
			gain.connect(ctx.destination);
			if (kind === "whoosh") {
				const bufferSize = Math.floor(ctx.sampleRate * 0.28);
				const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
				const data = buffer.getChannelData(0);
				for (let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
				const noise = ctx.createBufferSource();
				noise.buffer = buffer;
				const filter = ctx.createBiquadFilter();
				filter.type = "bandpass";
				filter.frequency.setValueAtTime(280, now);
				filter.frequency.exponentialRampToValueAtTime(1800, now + 0.14);
				filter.frequency.exponentialRampToValueAtTime(340, now + 0.28);
				gain.gain.setValueAtTime(0.001, now);
				gain.gain.exponentialRampToValueAtTime(volume, now + 0.1);
				gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
				noise.connect(filter);
				filter.connect(gain);
				noise.start(now);
				noise.stop(now + 0.29);
			} else {
				const osc = ctx.createOscillator();
				osc.type = kind === "click" ? "triangle" : "sine";
				osc.frequency.setValueAtTime(kind === "click" ? 920 : 520, now);
				osc.frequency.exponentialRampToValueAtTime(kind === "click" ? 240 : 180, now + 0.09);
				gain.gain.setValueAtTime(volume, now);
				gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
				osc.connect(gain);
				osc.start(now);
				osc.stop(now + 0.11);
			}
		},
		reset() {
			firedSfxKeys.clear();
		},
	};

	function postToHost(payload) {
		try {
			if (window.parent && window.parent !== window) {
				window.parent.postMessage({ source: "zaki-vfx-scene", ...payload }, "*");
			}
		} catch {
			// ignore
		}
	}

	function getDuration() {
		if (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
			return videoEl.duration;
		}
		return metaDuration;
	}

	function invokeFrame(t) {
		const duration = getDuration();
		const ctx = {
			t,
			duration,
			progress: duration > 0 ? ease.clamp(t / duration) : 0,
			width: metaWidth,
			height: metaHeight,
			mode,
			video: videoEl,
			ease,
			sfx,
		};
		for (const cb of frameCallbacks) {
			try {
				cb(t, duration, ctx);
			} catch (err) {
				console.error("[ZakiVFX] onFrame error:", err);
			}
		}
		if (typeof window.renderAtTime === "function") {
			try {
				window.renderAtTime(t, duration, ctx);
			} catch (err) {
				console.error("[ZakiVFX] renderAtTime error:", err);
			}
		}
	}

	function bindVideo(el) {
		videoEl = el;
		if (!videoEl) return;
		if (!videoEl.getAttribute("src") || videoEl.dataset.zakiAutobind !== "false") {
			videoEl.src = videoUrl;
		}
		videoEl.playsInline = true;
		videoEl.preload = "auto";
		if (mode === "export") {
			videoEl.muted = true;
			videoEl.pause();
		}
		videoEl.addEventListener("loadedmetadata", () => {
			postToHost({ type: "ready", duration: getDuration(), width: metaWidth, height: metaHeight });
			invokeFrame(videoEl.currentTime || 0);
		});
		videoEl.addEventListener("play", () => postToHost({ type: "playstate", playing: true }));
		videoEl.addEventListener("pause", () => postToHost({ type: "playstate", playing: false }));
		videoEl.addEventListener("ended", () => postToHost({ type: "playstate", playing: false }));
		videoEl.addEventListener("seeked", () => {
			sfx.reset();
			invokeFrame(videoEl.currentTime || 0);
			postToHost({ type: "time", currentTime: videoEl.currentTime || 0, duration: getDuration() });
		});
	}

	function startLoop() {
		if (mode === "export" || rafId !== null) return;
		const tick = () => {
			const t = videoEl ? videoEl.currentTime || 0 : 0;
			invokeFrame(t);
			if (Math.abs(t - lastReportedTime) >= 0.03) {
				lastReportedTime = t;
				postToHost({ type: "time", currentTime: t, duration: getDuration() });
			}
			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
	}

	window.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || data.target !== "zaki-vfx-scene") return;
		if (!videoEl) return;
		switch (data.type) {
			case "play":
				ensureAudioCtx();
				videoEl.play().catch(() => {});
				break;
			case "pause":
				videoEl.pause();
				break;
			case "seek":
				if (typeof data.time === "number" && Number.isFinite(data.time)) {
					videoEl.currentTime = Math.max(0, Math.min(data.time, getDuration() || data.time));
					invokeFrame(videoEl.currentTime);
				}
				break;
			case "setMuted":
				videoEl.muted = Boolean(data.muted);
				break;
			case "setVolume":
				if (typeof data.volume === "number") {
					videoEl.volume = ease.clamp(data.volume, 0, 1);
				}
				break;
			case "setRate":
				if (typeof data.rate === "number" && data.rate > 0) {
					videoEl.playbackRate = data.rate;
				}
				break;
		}
	});

	// Deterministic frame-exact seeker used by ZakiStudio's offscreen MP4 exporter.
	window.__zakiSeekAndRender = async function (targetSec) {
		const t = Math.max(0, Number(targetSec) || 0);
		if (videoEl) {
			videoEl.pause();
			if (videoEl.readyState < 2) {
				await new Promise((resolve) => {
					const done = () => resolve();
					videoEl.addEventListener("loadeddata", done, { once: true });
					setTimeout(done, 4000);
				});
			}
			if (Math.abs((videoEl.currentTime || 0) - t) > 0.001) {
				await new Promise((resolve) => {
					let finished = false;
					const done = () => {
						if (finished) return;
						finished = true;
						resolve();
					};
					videoEl.addEventListener("seeked", done, { once: true });
					videoEl.currentTime = Math.min(t, Math.max(0, (videoEl.duration || t) - 0.001));
					setTimeout(done, 1500);
				});
			}
		}
		invokeFrame(t);
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		return true;
	};

	function init() {
		const found = document.getElementById("base-video") || document.querySelector("video");
		if (found) bindVideo(found);
		startLoop();
		postToHost({ type: "mounted", duration: getDuration() });
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", init, { once: true });
	} else {
		init();
	}

	window.ZakiVFX = {
		mode,
		videoUrl,
		width: metaWidth,
		height: metaHeight,
		ease,
		sfx,
		getDuration,
		getVideo: () => videoEl,
		hasRenderer: () => frameCallbacks.length > 0 || typeof window.renderAtTime === "function",
		attachVideo: bindVideo,
		onFrame(fn) {
			if (typeof fn === "function") frameCallbacks.push(fn);
		},
	};
})();
`;

export interface ExportSceneToMp4Options {
	sceneHtmlPath: string;
	baseCutPath: string;
	destinationPath: string;
	ffmpegPath: string;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	hasAudio: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: { frame: number; totalFrames: number; percent: number }) => void;
}

/**
 * Renders an interactive `scene.html` frame-by-frame inside a hidden offscreen
 * Electron BrowserWindow and pipes PNG frames directly into FFmpeg with the
 * original `base-cut.mp4` audio track.
 */
export async function exportVfxSceneToMp4(options: ExportSceneToMp4Options): Promise<void> {
	const width = Math.max(320, Math.round(options.width / 2) * 2);
	const height = Math.max(240, Math.round(options.height / 2) * 2);
	const fps = Math.max(15, Math.min(60, Math.round(options.fps || 30)));
	const durationSec = Math.max(0.1, options.durationSec);
	const totalFrames = Math.max(1, Math.ceil(durationSec * fps));

	const tempOutPath = `${options.destinationPath}.rendering.${Date.now()}.mp4`;

	const ffArgs = ["-y", "-f", "image2pipe", "-vcodec", "png", "-framerate", String(fps), "-i", "-"];
	if (options.hasAudio) {
		ffArgs.push("-i", options.baseCutPath, "-map", "0:v:0", "-map", "1:a:0?");
	} else {
		ffArgs.push("-map", "0:v:0");
	}
	ffArgs.push(
		"-c:v",
		"libx264",
		"-preset",
		"fast",
		"-crf",
		"17",
		"-pix_fmt",
		"yuv420p",
		"-r",
		String(fps),
	);
	if (options.hasAudio) {
		ffArgs.push("-c:a", "aac", "-b:a", "192k", "-shortest");
	}
	ffArgs.push("-movflags", "+faststart", tempOutPath);

	const ffmpeg = spawn(options.ffmpegPath, ffArgs, { stdio: ["pipe", "ignore", "pipe"] });
	let ffStderr = "";
	ffmpeg.stderr.setEncoding("utf8");
	ffmpeg.stderr.on("data", (chunk: string) => {
		ffStderr = (ffStderr + chunk).slice(-4000);
	});

	const ffClosed = new Promise<void>((resolve, reject) => {
		ffmpeg.on("error", reject);
		ffmpeg.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`FFmpeg export exited ${code}: ${ffStderr.trim()}`));
		});
	});

	const win = new BrowserWindow({
		width,
		height,
		show: false,
		frame: false,
		useContentSize: true,
		enableLargerThanScreen: true,
		backgroundColor: "#000000",
		webPreferences: {
			offscreen: false,
			backgroundThrottling: false,
			contextIsolation: false,
			nodeIntegration: false,
			webSecurity: false,
		},
	});

	try {
		win.setContentSize(width, height);
		const sceneUrl = pathToFileURL(options.sceneHtmlPath);
		sceneUrl.searchParams.set("video", pathToFileURL(options.baseCutPath).toString());
		sceneUrl.searchParams.set("mode", "export");
		sceneUrl.searchParams.set("duration", durationSec.toFixed(4));
		sceneUrl.searchParams.set("width", String(width));
		sceneUrl.searchParams.set("height", String(height));

		await win.loadURL(sceneUrl.toString());
		// Ensure fonts and initial scripts settle
		await win.webContents.executeJavaScript(
			`document.fonts ? document.fonts.ready.then(() => true) : true`,
		);

		for (let frame = 0; frame < totalFrames; frame += 1) {
			if (options.signal?.aborted) {
				throw new Error("导出已取消");
			}
			const t = frame / fps;
			await win.webContents.executeJavaScript(
				`typeof window.__zakiSeekAndRender === "function" ? window.__zakiSeekAndRender(${t.toFixed(6)}) : Promise.resolve(true)`,
			);
			const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
			const pngBuf = image.toPNG();
			if (!ffmpeg.stdin.write(pngBuf)) {
				await new Promise<void>((resolve) => ffmpeg.stdin.once("drain", resolve));
			}
			if (frame === 0 || frame === totalFrames - 1 || frame % 5 === 0) {
				options.onProgress?.({
					frame: frame + 1,
					totalFrames,
					percent: Math.min(99, Math.round(((frame + 1) / totalFrames) * 100)),
				});
			}
		}

		ffmpeg.stdin.end();
		await ffClosed;
		await fs.rename(tempOutPath, options.destinationPath);
		options.onProgress?.({ frame: totalFrames, totalFrames, percent: 100 });
	} catch (err) {
		try {
			ffmpeg.stdin.end();
			ffmpeg.kill("SIGTERM");
		} catch {
			// ignore
		}
		await fs.rm(tempOutPath, { force: true }).catch(() => {
			// ignore cleanup error
		});
		throw err;
	} finally {
		if (!win.isDestroyed()) {
			win.destroy();
		}
	}
}

export async function ensureSceneRuntimeFile(workspaceDir: string): Promise<string> {
	const runtimePath = path.join(workspaceDir, "input", "scene-runtime.js");
	await fs.writeFile(runtimePath, VFX_SCENE_RUNTIME_JS, "utf8");
	return runtimePath;
}

export interface CaptureSnapshotsOptions {
	sceneHtmlPath: string;
	baseCutPath: string;
	outputDir: string;
	width: number;
	height: number;
	durationSec: number;
	times: number[];
	inspection?: { signal: AbortSignal; onProbe: (probe: FrameProbe) => void };
}

/**
 * Captures real composited JPEG frames of `output/scene.html` overlaid on
 * `input/base-cut.mp4` at the requested timestamps using a hidden Electron
 * BrowserWindow. Gives Antigravity / Codex real "eyes" to inspect its own VFX.
 */
export async function captureVfxSceneSnapshots(
	options: CaptureSnapshotsOptions,
): Promise<Array<{ timeSec: number; filePath: string }>> {
	const inspection = options.inspection;
	inspection?.signal.throwIfAborted();
	const rawW = Math.max(320, Math.round(options.width || 1920));
	const rawH = Math.max(240, Math.round(options.height || 1080));
	// Keep inspection snapshots compact (<=800px JPEG) so multimodal models inspect fast
	// without burning 60+ seconds on huge lossless PNGs.
	const maxDim = 800;
	const scale = Math.min(1, maxDim / Math.max(rawW, rawH));
	const width = Math.max(320, Math.round((rawW * scale) / 2) * 2);
	const height = Math.max(240, Math.round((rawH * scale) / 2) * 2);
	const durationSec = Math.max(0.1, options.durationSec);
	const clampedTimes = options.times
		.filter((t) => Number.isFinite(t) && t >= 0)
		.slice(0, inspection ? 20 : 4)
		.map((t) => Math.min(t, Math.max(0, durationSec - 0.02)));

	if (clampedTimes.length === 0) return [];
	await fs.mkdir(options.outputDir, { recursive: true });

	inspection?.signal.throwIfAborted();
	const win = new BrowserWindow({
		width,
		height,
		show: false,
		frame: false,
		useContentSize: true,
		enableLargerThanScreen: true,
		backgroundColor: "#000000",
		webPreferences: {
			offscreen: false,
			backgroundThrottling: false,
			partition: "vfx-snapshot-" + randomBytes(12).toString("hex"),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			webSecurity: false,
		},
	});

	const errors = new Set<string>();
	const destroy = () => {
		if (!win.isDestroyed()) win.destroy();
	};
	const timeout = setTimeout(destroy, 90_000);
	inspection?.signal.addEventListener("abort", destroy, { once: true });
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.webContents.on("will-navigate", (event) => event.preventDefault());
	if (inspection) {
		const sceneDir = path.dirname(options.sceneHtmlPath) + path.sep;
		const runtime = path.join(path.dirname(options.baseCutPath), "scene-runtime.js");
		win.webContents.on("console-message", (event) => {
			if (event.level === "error" && errors.size < 6) errors.add(event.message.slice(0, 240));
		});
		win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
			let allowed = /^(data|blob|about):/.test(details.url);
			if (details.url.startsWith("file:")) {
				try {
					const file = fileURLToPath(details.url);
					allowed = file.startsWith(sceneDir) || file === options.baseCutPath || file === runtime;
				} catch {
					allowed = false;
				}
			}
			if (!allowed && errors.size < 6)
				errors.add("使用了未归档的外部资源，请将资源放入 output/ 并相对引用");
			callback({ cancel: !allowed });
		});
	}
	const results: Array<{ timeSec: number; filePath: string }> = [];
	try {
		win.setContentSize(width, height);
		const sceneUrl = pathToFileURL(options.sceneHtmlPath);
		sceneUrl.searchParams.set("video", pathToFileURL(options.baseCutPath).toString());
		sceneUrl.searchParams.set("mode", "export");
		sceneUrl.searchParams.set("duration", durationSec.toFixed(4));
		sceneUrl.searchParams.set("width", String(rawW));
		sceneUrl.searchParams.set("height", String(rawH));

		await win.loadURL(sceneUrl.toString());
		await win.webContents.executeJavaScript(
			`document.fonts ? document.fonts.ready.then(() => true) : true`,
		);

		if (
			inspection &&
			!(await win.webContents.executeJavaScript(
				'Boolean(window.ZakiVFX?.hasRenderer?.() && window.__zakiSeekAndRender && document.querySelector("video#base-video"))',
			))
		)
			throw new Error("场景未正确绑定母带、运行时或动画回调。" + [...errors].join(" / "));
		for (const t of clampedTimes) {
			inspection?.signal.throwIfAborted();
			await win.webContents.executeJavaScript(
				`typeof window.__zakiSeekAndRender === "function" ? window.__zakiSeekAndRender(${t.toFixed(4)}) : Promise.resolve(true)`,
			);
			if (inspection) {
				const ready = await win.webContents.executeJavaScript(
					"(() => {const video = window.ZakiVFX.getVideo(); return !!video && !video.error && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - " +
						t.toFixed(4) +
						") < 0.15 && [...document.images].every(im => !im.currentSrc || im.naturalWidth > 0)})()",
				);
				if (!ready || errors.size)
					throw new Error(t + "s 母带定位、素材或场景渲染失败 " + [...errors].join(" / "));
			}
			const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
			if (errors.size) throw new Error(t + "s " + [...errors].join(" / "));
			if (image.isEmpty()) throw new Error("未能取得合成画面 " + t + "s");
			inspection?.onProbe({
				timeSec: t,
				luma: frameLuma(image.resize({ width: 32, height: 18 }).toBitmap()),
			});
			const fileName = `snap_${t.toFixed(2)}s.jpg`;
			const filePath = path.join(options.outputDir, fileName);
			await fs.writeFile(filePath, image.toJPEG(80));
			results.push({ timeSec: t, filePath });
		}
		return results;
	} finally {
		clearTimeout(timeout);
		inspection?.signal.removeEventListener("abort", destroy);
		destroy();
	}
}

export interface AnnotatedFrameTarget {
	id: string;
	index: number;
	timeSec: number;
	x: number;
	y: number;
	w: number;
	h: number;
	kind: "box" | "point";
	note: string;
}

/**
 * Captures real composited JPEG frames with crisp `#FF4F00` numbered callout
 * boxes/pins overlaid at the user's exact normalized coordinates so the AI
 * director can visually inspect (`view_file`) the exact region to modify.
 */
export async function captureAnnotatedSceneFrames(options: {
	sceneHtmlPath?: string | null;
	baseCutPath: string;
	outputDir: string;
	width: number;
	height: number;
	durationSec: number;
	annotations: AnnotatedFrameTarget[];
}): Promise<Map<string, string>> {
	const resultMap = new Map<string, string>();
	if (options.annotations.length === 0) return resultMap;

	const rawW = Math.max(320, Math.round(options.width / 2) * 2);
	const rawH = Math.max(240, Math.round(options.height / 2) * 2);
	const scale = Math.min(1, 1080 / rawW);
	const width = Math.max(320, Math.round((rawW * scale) / 2) * 2);
	const height = Math.max(240, Math.round((rawH * scale) / 2) * 2);
	const durationSec = Math.max(0.1, options.durationSec);

	await fs.mkdir(options.outputDir, { recursive: true });

	// Group annotations that share the same ~0.05s timestamp into a single screenshot
	const groups = new Map<string, { timeSec: number; items: AnnotatedFrameTarget[] }>();
	for (const ann of options.annotations) {
		const clamped = Math.max(0, Math.min(ann.timeSec, Math.max(0, durationSec - 0.02)));
		const key = clamped.toFixed(2);
		const existing = groups.get(key);
		if (existing) {
			existing.items.push(ann);
		} else {
			groups.set(key, { timeSec: clamped, items: [ann] });
		}
	}

	const win = new BrowserWindow({
		width,
		height,
		show: false,
		frame: false,
		useContentSize: true,
		enableLargerThanScreen: true,
		backgroundColor: "#000000",
		webPreferences: {
			offscreen: false,
			backgroundThrottling: false,
			contextIsolation: false,
			nodeIntegration: false,
			webSecurity: false,
		},
	});

	try {
		win.setContentSize(width, height);
		const videoFileUrl = pathToFileURL(options.baseCutPath).toString();
		if (options.sceneHtmlPath) {
			const sceneUrl = pathToFileURL(options.sceneHtmlPath);
			sceneUrl.searchParams.set("video", videoFileUrl);
			sceneUrl.searchParams.set("mode", "export");
			sceneUrl.searchParams.set("duration", durationSec.toFixed(4));
			sceneUrl.searchParams.set("width", String(width));
			sceneUrl.searchParams.set("height", String(height));
			await win.loadURL(sceneUrl.toString());
		} else {
			const html = `<!doctype html><html><body style="margin:0;background:#000;overflow:hidden"><video id="base-video" src="${videoFileUrl}" muted playsinline style="width:100vw;height:100vh;object-fit:contain;display:block"></video></body></html>`;
			await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
		}
		await win.webContents.executeJavaScript(
			`document.fonts ? document.fonts.ready.then(() => true) : true`,
		);

		const stamp = Date.now().toString(36);
		for (const [key, group] of groups) {
			await win.webContents.executeJavaScript(`
				(async () => {
					const t = ${group.timeSec.toFixed(4)};
					if (typeof window.__zakiSeekAndRender === "function") {
						await window.__zakiSeekAndRender(t);
					} else {
						const v = document.getElementById("base-video") || document.querySelector("video");
						if (v) {
							v.pause();
							if (v.readyState < 2) {
								await new Promise((r) => { v.addEventListener("loadeddata", r, { once: true }); setTimeout(r, 3000); });
							}
							await new Promise((r) => { v.addEventListener("seeked", r, { once: true }); v.currentTime = t; setTimeout(r, 1500); });
						}
					}
					const prev = document.getElementById("__zaki-ann-overlay");
					if (prev) prev.remove();
					const layer = document.createElement("div");
					layer.id = "__zaki-ann-overlay";
					layer.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
					const items = ${JSON.stringify(group.items.map((it) => ({ index: it.index, x: it.x, y: it.y, w: it.w, h: it.h, kind: it.kind })))};
					for (const it of items) {
						if (it.kind === "point") {
							const pin = document.createElement("div");
							pin.textContent = "#" + it.index;
							pin.style.cssText = "position:absolute;left:" + (it.x * 100) + "%;top:" + (it.y * 100) + "%;transform:translate(-50%,-50%);min-width:26px;height:26px;padding:0 7px;border-radius:999px;background:#FF4F00;color:#fff;font:700 13px/26px -apple-system,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff,0 4px 12px rgba(0,0,0,0.5);";
							layer.appendChild(pin);
						} else {
							const box = document.createElement("div");
							box.style.cssText = "position:absolute;left:" + (it.x * 100) + "%;top:" + (it.y * 100) + "%;width:" + (it.w * 100) + "%;height:" + (it.h * 100) + "%;border:3px solid #FF4F00;background:rgba(255,79,0,0.12);box-sizing:border-box;border-radius:4px;box-shadow:0 0 0 1px rgba(0,0,0,0.65);";
							const tag = document.createElement("div");
							tag.textContent = "#" + it.index;
							tag.style.cssText = "position:absolute;left:-3px;top:-26px;height:23px;padding:0 8px;border-radius:4px;background:#FF4F00;color:#fff;font:700 13px/23px -apple-system,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,0.45);";
							box.appendChild(tag);
							layer.appendChild(box);
						}
					}
					document.body.appendChild(layer);
					await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
					return true;
				})()
			`);
			const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
			const filePath = path.join(options.outputDir, `ann_${stamp}_${key}s.jpg`);
			await fs.writeFile(filePath, image.toJPEG(85));
			for (const it of group.items) {
				resultMap.set(it.id, filePath);
			}
		}
		return resultMap;
	} finally {
		if (!win.isDestroyed()) {
			win.destroy();
		}
	}
}

export interface SnapRequestContext {
	workspaceDir: string;
	width: number;
	height: number;
	durationSec: number;
}

/**
 * Lightweight loopback-only HTTP server that lets workspace scripts
 * (`node input/snap.mjs 0.5 3.0 8.0`) ask Electron to capture real composited
 * preview frames of `output/scene.html` with zero external browser deps.
 */
export class VfxSnapshotServer {
	private server: http.Server | null = null;
	private port = 0;
	private readonly token = randomBytes(16).toString("hex");
	private readonly workspaces = new Map<string, SnapRequestContext>();

	registerWorkspace(workspaceDir: string, ctx: SnapRequestContext): void {
		this.workspaces.set(path.resolve(workspaceDir), ctx);
	}

	async ensureStarted(): Promise<{ endpoint: string; token: string }> {
		if (this.server && this.port > 0) {
			return { endpoint: `http://127.0.0.1:${this.port}/snap`, token: this.token };
		}
		const server = http.createServer(async (req, res) => {
			if (req.method !== "POST" || req.url !== "/snap") {
				res.writeHead(404);
				res.end("Not found");
				return;
			}
			if (req.headers["x-zaki-token"] !== this.token) {
				res.writeHead(403);
				res.end("Forbidden");
				return;
			}
			let body = "";
			for await (const chunk of req) {
				body += String(chunk);
				if (body.length > 64_000) break;
			}
			try {
				const parsed = JSON.parse(body) as { workspaceDir?: string; times?: number[] };
				const resolved = parsed.workspaceDir ? path.resolve(parsed.workspaceDir) : "";
				const ctx = this.workspaces.get(resolved);
				if (!ctx) {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: false, error: "Unregistered workspace" }));
					return;
				}
				const sceneHtmlPath = path.join(ctx.workspaceDir, "output", "scene.html");
				const baseCutPath = path.join(ctx.workspaceDir, "input", "base-cut.mp4");
				const outputDir = path.join(ctx.workspaceDir, "work", "preview-snaps");
				const times =
					Array.isArray(parsed.times) && parsed.times.length > 0
						? parsed.times.map(Number)
						: [0.5, ctx.durationSec * 0.35, ctx.durationSec * 0.7];
				const snaps = await captureVfxSceneSnapshots({
					sceneHtmlPath,
					baseCutPath,
					outputDir,
					width: ctx.width,
					height: ctx.height,
					durationSec: ctx.durationSec,
					times,
				});
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true, snapshots: snaps }));
			} catch (err) {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						ok: false,
						error: err instanceof Error ? err.message : String(err),
					}),
				);
			}
		});

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address();
				if (addr && typeof addr === "object") {
					this.port = addr.port;
					this.server = server;
					resolve();
				} else {
					reject(new Error("Failed to bind snapshot loopback server"));
				}
			});
		});

		return { endpoint: `http://127.0.0.1:${this.port}/snap`, token: this.token };
	}
}

export async function ensureSnapHelperFile(
	workspaceDir: string,
	endpoint: string,
	token: string,
): Promise<string> {
	const helperPath = path.join(workspaceDir, "input", "snap.mjs");
	const script = `#!/usr/bin/env node
// ZakiStudio Real-Time VFX Snapshot Helper (read-only)
// Usage: node input/snap.mjs 0.5 3.2 8.0
const times = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n) && n >= 0);
const res = await fetch(${JSON.stringify(endpoint)}, {
	method: "POST",
	headers: { "Content-Type": "application/json", "x-zaki-token": ${JSON.stringify(token)} },
	body: JSON.stringify({ workspaceDir: ${JSON.stringify(workspaceDir)}, times }),
});
const data = await res.json();
if (!data.ok) {
	console.error("Snapshot failed:", data.error || res.statusText);
	process.exit(1);
}
for (const snap of data.snapshots || []) {
	console.log(\`\${snap.timeSec.toFixed(2)}s -> \${snap.filePath}\`);
}
`;
	await fs.writeFile(helperPath, script, "utf8");
	return helperPath;
}
