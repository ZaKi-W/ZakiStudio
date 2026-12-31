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
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserWindow } from "electron";
import cursorSwarmScript from "./vfx-cursor-swarm.js?raw";
import { resolveFrozenRuntimePath } from "./vfx-draft";
import {
	buildAacEncodeArgs,
	buildH264EncodeArgs,
	probeVfxFfmpegCapabilities,
} from "./vfx-ffmpeg-encoder";
import { type FrameProbe, frameLuma } from "./vfx-frame-analysis";
import { assertSafeWorkspacePath } from "./vfx-path-guard";
import { parseSwarmEvents, synthesizeSwarmEvent, writeSwarmWav } from "./vfx-sfx-offline";

export const VFX_SCENE_RUNTIME_JS = `/* ZakiStudio Real-Time VFX Scene Runtime (read-only helper) */
(function () {
	const params = new URLSearchParams(window.location.search);
	const videoUrl = params.get("video") || "../input/base-cut.mp4";
	const mode = params.get("mode") || "preview";
	const metaDuration = Number(params.get("duration") || "0") || 0;
	const metaWidth = Number(params.get("width") || "1920") || 1920;
	const metaHeight = Number(params.get("height") || "1080") || 1080;
	const metaSourceFps = Number(params.get("sourceFps") || "0") || 0;

	let videoEl = null;
	const frameCallbacks = [];
	let rafId = null;
	let lastReportedTime = -1;
	let audioCtx = null;
	const firedSfxKeys = new Set();
	const activeAudioNodes = new Set();
	const registeredMediaVideos = [];
	const transitionBridges = [];
	const savedSpeakerStyles = new WeakMap();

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
	const synthesizeSwarmEvent = ${synthesizeSwarmEvent.toString()};
	function trackAudioNode(node, gainNode) {
		const entry = { node, gainNode };
		activeAudioNodes.add(entry);
		node.onended = () => activeAudioNodes.delete(entry);
	}
	const sfx = {
		stopAll() {
			for (const entry of activeAudioNodes) {
				try {
					if (entry.gainNode && audioCtx) {
						entry.gainNode.gain.setTargetAtTime(0.0001, audioCtx.currentTime, 0.01);
					}
					entry.node.stop();
				} catch {
					// already stopped
				}
			}
			activeAudioNodes.clear();
		},
		playSwarm(event, volume) {
			const ctx = ensureAudioCtx();
			if (!ctx || !volume) return;
			const samples = synthesizeSwarmEvent(event);
			const buffer = ctx.createBuffer(1, samples.length, 48000);
			buffer.copyToChannel(samples, 0);
			const source = ctx.createBufferSource();
			source.buffer = buffer;
			const pan = ctx.createStereoPanner();
			pan.pan.value = event.pan;
			const gain = ctx.createGain();
			gain.gain.value = volume;
			source.connect(pan).connect(gain).connect(ctx.destination);
			trackAudioNode(source, gain);
			source.start();
		},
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
			sfx.stopAll();
		},
	};

	function computeMediaLocalTime(entry, t) {
		const raw = t - entry.startSec;
		const clipSpan = Number.isFinite(entry.endSec)
			? Math.max(0, entry.endSec - entry.startSec)
			: Number.isFinite(entry.video.duration) && entry.video.duration > 0
				? entry.video.duration
				: Infinity;
		const visibleEnd =
			Number.isFinite(entry.visibleEndSec) && entry.visibleEndSec > entry.endSec
				? entry.visibleEndSec
				: entry.endSec;
		const visibleSpan = Number.isFinite(visibleEnd)
			? Math.max(clipSpan, visibleEnd - entry.startSec)
			: clipSpan;
		const active = t >= entry.startSec - 1e-4 && t <= entry.startSec + visibleSpan + 1e-4;
		const dur =
			Number.isFinite(entry.video.duration) && entry.video.duration > 0
				? entry.video.duration
				: clipSpan;
		if (!active) return { active: false, localTime: raw < 0 ? 0 : clipSpan };
		let localTime = Math.max(0, raw);
		if (entry.loop && Number.isFinite(dur) && dur > 0) {
			localTime = localTime % dur;
		} else {
			const maxContent = Number.isFinite(clipSpan) ? clipSpan : dur;
			const maxBound =
				Number.isFinite(dur) && dur > 0
					? Math.min(maxContent, Math.max(0, dur - 0.001))
					: maxContent;
			if (Number.isFinite(maxBound)) {
				localTime = Math.min(localTime, maxBound);
			}
		}
		return { active: true, localTime };
	}

	function getMasterVideo() {
		if (videoEl) return videoEl;
		return document.getElementById("base-video");
	}

	function isMasterVideo(el) {
		if (!el) return false;
		if (el === videoEl) return true;
		if (el.id === "base-video") return true;
		const master = getMasterVideo();
		return Boolean(master && el === master);
	}

	const presentedFrameState = new WeakMap();

	function syncRegisteredMediaVideosPreview(t, exact = false) {
		const master = getMasterVideo();
		const masterPlaying = Boolean(master && !master.paused && !master.ended);
		const masterRate = master && master.playbackRate > 0 ? master.playbackRate : 1;
		for (const entry of registeredMediaVideos) {
			const v = entry.video;
			if (!v || v.error || isMasterVideo(v)) continue;
			const { active, localTime } = computeMediaLocalTime(entry, t);
			if (!active) {
				if (!v.paused) v.pause();
				continue;
			}
			if (Math.abs((v.playbackRate || 1) - masterRate) > 0.01) {
				v.playbackRate = masterRate;
			}
			// During pause, scrub, or rate changes enforce exact frame alignment;
			// during continuous forward playback allow small decoder jitter before correcting.
			const threshold = exact || !masterPlaying ? 0.005 : 0.08;
			if (Math.abs((v.currentTime || 0) - localTime) > threshold) {
				try {
					v.currentTime = localTime;
				} catch {
					// ignore not-yet-seekable media
				}
			}
			if (masterPlaying && !exact && v.paused) {
				v.play().catch(() => {});
			} else if ((!masterPlaying || exact) && !v.paused) {
				v.pause();
			}
		}
	}

	function isPresentedFrameValid(
		presentedTime,
		clamped,
		sourceFps,
		toleranceSec,
		explicitTolerance,
		durationSec,
	) {
		if (!Number.isFinite(presentedTime)) return false;
		if (!explicitTolerance && Number.isFinite(sourceFps) && sourceFps > 0) {
			// For known constant frame rate, compute the exact frame index holding at clamped.
			// A tiny +1e-6 frame-index epsilon guards float representation (e.g. 2.0 * 30 = 59.999999999)
			// without advancing into the next frame at fractional samples like 0.033333s @ 30fps.
			const expectedFrame = Math.max(0, Math.floor(clamped * sourceFps + 1e-6));
			const expectedPts = expectedFrame / sourceFps;
			const eps = Math.min(0.002, 0.2 / sourceFps);
			return Math.abs(presentedTime - expectedPts) <= eps;
		}
		if (
			!explicitTolerance &&
			Number.isFinite(durationSec) &&
			durationSec > 0 &&
			clamped >= durationSec - 0.005
		) {
			// When holding the final frame of a finite auxiliary clip whose own FPS was not explicitly
			// declared, accept any legitimate final frame grid point (e.g. 89/30=2.9667s or 179/60=2.9833s
			// for a 3.0s clip) while rejecting earlier frames.
			const minGridFps = metaSourceFps > 0 ? Math.min(metaSourceFps, 30) : 30;
			const maxTailSpan = 1 / minGridFps + 0.002;
			return (
				presentedTime <= clamped + 0.002 &&
				durationSec - presentedTime <= maxTailSpan &&
				durationSec - presentedTime >= -0.002
			);
		}
		return Math.abs(presentedTime - clamped) <= toleranceSec;
	}

	async function seekMediaVideoOnce(v, label, targetSec, opts) {
		const { timeoutMs, signal, toleranceSec, explicitTolerance, sourceFps, forceReseek } = opts;
		if (!v) {
			return { ok: false, reason: "missing", label, targetSec, actualSec: Number.NaN };
		}
		if (signal?.aborted) {
			return { ok: false, reason: "aborted", label, targetSec, actualSec: v.currentTime || 0 };
		}
		if (v.error) {
			return { ok: false, reason: "error", label, targetSec, actualSec: v.currentTime || 0 };
		}
		v.pause();
		if (v.readyState < 2) {
			const loaded = await new Promise((resolve) => {
				let done = false;
				let timer = null;
				const cleanup = () => {
					if (timer !== null) clearTimeout(timer);
					v.removeEventListener("loadeddata", onLoaded);
					v.removeEventListener("error", onError);
					signal?.removeEventListener("abort", onAbort);
				};
				const finish = (status) => {
					if (done) return;
					done = true;
					cleanup();
					resolve(status);
				};
				const onLoaded = () => finish("ok");
				const onError = () => finish("error");
				const onAbort = () => finish("aborted");
				v.addEventListener("loadeddata", onLoaded);
				v.addEventListener("error", onError);
				signal?.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(() => finish("timeout"), timeoutMs);
			});
			if (loaded !== "ok" || v.error || v.readyState < 2) {
				presentedFrameState.delete(v);
				return {
					ok: false,
					reason: v.error ? "error" : loaded === "ok" ? "not_loaded" : loaded,
					label,
					targetSec,
					actualSec: v.currentTime || 0,
				};
			}
		}
		const maxT =
			Number.isFinite(v.duration) && v.duration > 0 ? Math.max(0, v.duration - 0.001) : targetSec;
		const clamped = Math.max(0, Math.min(targetSec, maxT));
		const srcKey = v.currentSrc || v.getAttribute?.("src") || "";
		if (forceReseek) {
			presentedFrameState.delete(v);
		}
		const lastPresented = presentedFrameState.get(v);
		// Fast path: identical frame already decoded and verified for this exact source.
		if (
			!forceReseek &&
			lastPresented &&
			lastPresented.srcKey === srcKey &&
			Math.abs(lastPresented.time - clamped) <= 0.0005 &&
			Math.abs((v.currentTime || 0) - clamped) <= 0.0005 &&
			v.readyState >= 2 &&
			!v.seeking &&
			!v.error
		) {
			return { ok: true, label, targetSec: clamped, actualSec: lastPresented.presentedTime, fastPath: true };
		}

		const hasRvfc = typeof v.requestVideoFrameCallback === "function";
		// If the verified fast-path above did not match, never bypass seeking or rVFC proof
		// even if v.currentTime already equals clamped from a previous failed attempt.
		const needsSeek = true;
		let rvfcPromise = null;
		let rvfcCancel = () => {};
		if (needsSeek && hasRvfc && !v.error) {
			// Register rVFC BEFORE changing currentTime so fast synchronous/microtask frame
			// presentations are never missed, and never forge success when callback never fires.
			rvfcPromise = new Promise((resolve) => {
				let done = false;
				let timer = null;
				let cbId = null;
				const cleanup = () => {
					if (timer !== null) clearTimeout(timer);
					if (cbId !== null && typeof v.cancelVideoFrameCallback === "function") {
						try {
							v.cancelVideoFrameCallback(cbId);
						} catch {
							// ignore
						}
					}
					signal?.removeEventListener("abort", onAbort);
				};
				const finish = (res) => {
					if (done) return;
					done = true;
					cleanup();
					resolve(res);
				};
				rvfcCancel = () => finish({ ok: false, reason: "cancelled", mediaTime: v.currentTime || 0 });
				const onAbort = () =>
					finish({ ok: false, reason: "aborted", mediaTime: v.currentTime || 0 });
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					cbId = v.requestVideoFrameCallback((_now, meta) => {
						cbId = null;
						const mt = meta && Number.isFinite(meta.mediaTime) ? meta.mediaTime : Number.NaN;
						finish({ ok: Number.isFinite(mt), reason: Number.isFinite(mt) ? undefined : "invalid_media_time", mediaTime: mt });
					});
				} catch {
					finish({ ok: false, reason: "rvfc_error", mediaTime: v.currentTime || 0 });
					return;
				}
				timer = setTimeout(() => {
					finish({
						ok: false,
						reason: v.error ? "error" : "frame_callback_timeout",
						mediaTime: v.currentTime || 0,
					});
				}, Math.min(timeoutMs, 250));
			});
		}

		if (needsSeek) {
			const seekStatus = await new Promise((resolve) => {
				let done = false;
				let timer = null;
				const cleanup = () => {
					if (timer !== null) clearTimeout(timer);
					v.removeEventListener("seeked", onSeeked);
					v.removeEventListener("error", onError);
					signal?.removeEventListener("abort", onAbort);
				};
				const finish = (status) => {
					if (done) return;
					done = true;
					cleanup();
					resolve(status);
				};
				const onSeeked = () => finish("ok");
				const onError = () => finish("error");
				const onAbort = () => finish("aborted");
				v.addEventListener("seeked", onSeeked);
				v.addEventListener("error", onError);
				signal?.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(() => finish("timeout"), timeoutMs);
				try {
					v.currentTime = clamped;
				} catch {
					finish("error");
				}
			});
			if (seekStatus !== "ok") {
				rvfcCancel();
				presentedFrameState.delete(v);
				return {
					ok: false,
					reason: v.error ? "error" : seekStatus,
					label,
					targetSec: clamped,
					actualSec: v.currentTime || 0,
				};
			}
		}

		let presentedTime = v.currentTime || 0;
		if (rvfcPromise) {
			const frameRes = await rvfcPromise;
			if (!frameRes.ok) {
				presentedFrameState.delete(v);
				return {
					ok: false,
					reason: frameRes.reason || "frame_callback_timeout",
					label,
					targetSec: clamped,
					actualSec: frameRes.mediaTime,
				};
			}
			presentedTime = frameRes.mediaTime;
		} else if (!hasRvfc) {
			// Explicit non-rVFC fallback (e.g. jsdom or legacy decoders): verify seeked state & clock.
			presentedTime = v.currentTime || 0;
		}

		if (v.error || v.readyState < 2 || v.seeking) {
			presentedFrameState.delete(v);
			return {
				ok: false,
				reason: v.error ? "error" : "not_loaded",
				label,
				targetSec: clamped,
				actualSec: presentedTime,
			};
		}
		if (
			!isPresentedFrameValid(
				presentedTime,
				clamped,
				sourceFps,
				toleranceSec,
				explicitTolerance,
				v.duration,
			)
		) {
			presentedFrameState.delete(v);
			return {
				ok: false,
				reason: "drift",
				label,
				targetSec: clamped,
				actualSec: presentedTime,
			};
		}
		presentedFrameState.set(v, { srcKey, time: clamped, presentedTime });
		return { ok: true, label, targetSec: clamped, actualSec: presentedTime, fastPath: false };
	}

	async function seekMediaVideoExact(v, label, targetSec, opts = {}) {
		const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 2000;
		const toleranceSec = Number.isFinite(opts.toleranceSec) ? opts.toleranceSec : 0.02;
		const explicitTolerance = Boolean(opts.explicitTolerance);
		const sourceFps = Number.isFinite(opts.sourceFps) && opts.sourceFps > 0 ? opts.sourceFps : null;
		const first = await seekMediaVideoOnce(v, label, targetSec, {
			timeoutMs,
			signal: opts.signal,
			toleranceSec,
			explicitTolerance,
			sourceFps,
			forceReseek: false,
		});
		if (first.ok || first.reason === "error" || first.reason === "missing" || first.reason === "aborted") {
			return first;
		}
		// Bounded single retry with forced re-seek & fresh frame presentation proof.
		return seekMediaVideoOnce(v, label, targetSec, {
			timeoutMs,
			signal: opts.signal,
			toleranceSec,
			explicitTolerance,
			sourceFps,
			forceReseek: true,
		});
	}

	function registerMediaVideo(video, options = {}) {
		const el = typeof video === "string" ? document.querySelector(video) : video;
		if (!el) throw new Error("ZakiVFX.registerMediaVideo: missing video element");
		// P0-1 invariant: the master base-video is never registered as an auxiliary track,
		// regardless of whether registerMediaVideo is called before or after DOMContentLoaded.
		if (isMasterVideo(el)) {
			return {
				isMaster: true,
				unregister() {
					// no-op for master video
				},
			};
		}
		const startSec = Number(options.startSec);
		const endSec = options.endSec === undefined ? Infinity : Number(options.endSec);
		if (!Number.isFinite(startSec) || startSec < 0) {
			throw new Error("ZakiVFX.registerMediaVideo: invalid startSec");
		}
		if (endSec !== Infinity && (!Number.isFinite(endSec) || endSec <= startSec)) {
			throw new Error("ZakiVFX.registerMediaVideo: invalid endSec");
		}
		const visibleEndSec =
			options.visibleEndSec === undefined
				? endSec
				: Number.isFinite(Number(options.visibleEndSec))
					? Math.max(endSec, Number(options.visibleEndSec))
					: endSec;
		const sourceFps =
			Number.isFinite(options.sourceFps) && options.sourceFps > 0 ? Number(options.sourceFps) : null;
		el.playsInline = true;
		el.preload = "auto";
		if (options.muted !== false) el.muted = true;
		if (mode === "export") {
			el.muted = true;
			el.pause();
		}
		const entry = {
			video: el,
			startSec,
			endSec,
			visibleEndSec,
			loop: Boolean(options.loop),
			sourceFps,
		};
		const existing = registeredMediaVideos.findIndex((item) => item.video === el);
		if (existing >= 0) registeredMediaVideos[existing] = entry;
		else registeredMediaVideos.push(entry);
		return {
			isMaster: false,
			unregister() {
				const idx = registeredMediaVideos.indexOf(entry);
				if (idx >= 0) registeredMediaVideos.splice(idx, 1);
			},
		};
	}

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

	function invokeFrame(t, exactPreview = false) {
		if (mode !== "export") {
			syncRegisteredMediaVideosPreview(t, exactPreview);
		}
		const duration = getDuration();
		const renderErrors = [];
		const ctx = {
			t,
			duration,
			progress: duration > 0 ? ease.clamp(t / duration) : 0,
			width: metaWidth,
			height: metaHeight,
			mode,
			video: videoEl,
			cursorSwarm: window.ZakiVFX.cursorSwarm,
			registerMediaVideo,
			ease,
			sfx,
		};
		for (const cb of frameCallbacks) {
			try {
				cb(t, duration, ctx);
			} catch (err) {
				console.error("[ZakiVFX] onFrame error:", err);
				renderErrors.push(err instanceof Error ? err.message : String(err));
			}
		}
		if (typeof window.renderAtTime === "function") {
			try {
				window.renderAtTime(t, duration, ctx);
			} catch (err) {
				console.error("[ZakiVFX] renderAtTime error:", err);
				renderErrors.push(err instanceof Error ? err.message : String(err));
			}
		}
		return renderErrors;
	}

	function bindVideo(el) {
		videoEl = el;
		if (!videoEl) return;
		// Ensure master video is never left in auxiliary tracks even if attached late.
		for (let i = registeredMediaVideos.length - 1; i >= 0; i--) {
			if (registeredMediaVideos[i].video === videoEl) {
				registeredMediaVideos.splice(i, 1);
			}
		}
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
		videoEl.addEventListener("pause", () => {
			sfx.stopAll();
			for (const entry of registeredMediaVideos) entry.video?.pause?.();
			invokeFrame(videoEl.currentTime || 0, true);
			postToHost({ type: "playstate", playing: false });
		});
		videoEl.addEventListener("ended", () => {
			sfx.stopAll();
			for (const entry of registeredMediaVideos) entry.video?.pause?.();
			postToHost({ type: "playstate", playing: false });
		});
		videoEl.addEventListener("seeked", () => {
			sfx.reset();
			invokeFrame(videoEl.currentTime || 0, true);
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
					invokeFrame(videoEl.currentTime, true);
				}
				break;
			case "setMuted":
				videoEl.muted = Boolean(data.muted);
				if (videoEl.muted) sfx.stopAll();
				break;
			case "setVolume":
				if (typeof data.volume === "number") {
					videoEl.volume = ease.clamp(data.volume, 0, 1);
				}
				break;
			case "setRate":
				if (typeof data.rate === "number" && data.rate > 0) {
					videoEl.playbackRate = data.rate;
					sfx.stopAll();
					for (const entry of registeredMediaVideos) {
						if (entry.video) entry.video.playbackRate = data.rate;
					}
					invokeFrame(videoEl.currentTime || 0, true);
				}
				break;
		}
	});

	// Deterministic frame-exact seeker used by ZakiStudio's offscreen MP4 exporter.
	// Returns structured readiness status; never silently ignores failed seeks or render exceptions.
	window.__zakiSeekAndRender = async function (targetSec, opts = {}) {
		await window.ZakiVFX.cursorSwarm.ready();
		const t = Math.max(0, Number(targetSec) || 0);
		const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 2500;
		const masterSourceFps =
			Number.isFinite(opts.sourceFps) && opts.sourceFps > 0
				? Number(opts.sourceFps)
				: metaSourceFps > 0
					? metaSourceFps
					: null;
		const master = getMasterVideo();
		const seeks = [];
		if (master) {
			const explicitMasterTol =
				Number.isFinite(opts.masterToleranceSec) || Number.isFinite(opts.toleranceSec);
			const masterTol = Number.isFinite(opts.masterToleranceSec)
				? opts.masterToleranceSec
				: Number.isFinite(opts.toleranceSec)
					? opts.toleranceSec
					: masterSourceFps
						? 1 / masterSourceFps + 0.0015
						: 0.025;
			seeks.push(
				seekMediaVideoExact(master, "base-video", t, {
					timeoutMs: Math.max(timeoutMs, 4000),
					signal: opts.signal,
					toleranceSec: masterTol,
					explicitTolerance: explicitMasterTol,
					sourceFps: masterSourceFps,
				}),
			);
		}
		for (const [idx, entry] of registeredMediaVideos.entries()) {
			if (isMasterVideo(entry.video)) continue;
			const { active, localTime } = computeMediaLocalTime(entry, t);
			if (active) {
				const label = entry.video?.id ? "#" + entry.video.id : "media-video[" + idx + "]";
				const explicitAuxTol = Number.isFinite(opts.toleranceSec);
				const auxTol = explicitAuxTol
					? opts.toleranceSec
					: entry.sourceFps
						? 1 / entry.sourceFps + 0.0015
						: 0.02; // rejects 2-frame drift at 60fps (33.3ms) while allowing single-frame quantization
				seeks.push(
					seekMediaVideoExact(entry.video, label, localTime, {
						timeoutMs,
						signal: opts.signal,
						toleranceSec: auxTol,
						explicitTolerance: explicitAuxTol,
						sourceFps: entry.sourceFps,
					}),
				);
			} else if (entry.video && !entry.video.paused) {
				entry.video.pause();
			}
		}
		const results = seeks.length ? await Promise.all(seeks) : [];
		const errors = results.filter((r) => !r.ok);
		const fastPathCount = results.filter((r) => r.ok && r.fastPath).length;
		if (errors.length > 0) {
			return { ok: false, errors, fastPathCount };
		}
		const renderErrors = invokeFrame(t);
		if (renderErrors.length > 0) {
			return {
				ok: false,
				errors: renderErrors.map((msg) => ({
					label: "renderer",
					reason: "render_error: " + msg,
					targetSec: t,
					actualSec: t,
				})),
				fastPathCount,
			};
		}
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		return { ok: true, errors: [], fastPathCount };
	};
	window.__zakiCheckMediaReady = function (targetSec, opts = {}) {
		const t = Math.max(0, Number(targetSec) || 0);
		const issues = [];
		const masterSourceFps =
			Number.isFinite(opts.sourceFps) && opts.sourceFps > 0
				? Number(opts.sourceFps)
				: metaSourceFps > 0
					? metaSourceFps
					: null;
		const master = getMasterVideo();
		if (master) {
			const maxT =
				Number.isFinite(master.duration) && master.duration > 0
					? Math.max(0, master.duration - 0.001)
					: t;
			const clamped = Math.max(0, Math.min(t, maxT));
			if (master.error || master.readyState < 2 || master.seeking) {
				issues.push("base-video not ready");
			} else {
				const lastPresented = presentedFrameState.get(master);
				const checkTime =
					lastPresented && Math.abs(lastPresented.time - clamped) <= 0.001
						? lastPresented.presentedTime
						: master.currentTime || 0;
				if (!isPresentedFrameValid(checkTime, clamped, masterSourceFps, 0.025, false, master.duration)) {
					issues.push("base-video seek drift");
				}
			}
		}
		for (const [idx, entry] of registeredMediaVideos.entries()) {
			if (isMasterVideo(entry.video)) continue;
			const { active, localTime } = computeMediaLocalTime(entry, t);
			if (!active) continue;
			const v = entry.video;
			const label = v?.id ? "#" + v.id : "media-video[" + idx + "]";
			if (!v || v.error || v.readyState < 2 || v.seeking) {
				issues.push(label + " not ready");
			} else {
				const lastPresented = presentedFrameState.get(v);
				const checkTime =
					lastPresented && Math.abs(lastPresented.time - localTime) <= 0.001
						? lastPresented.presentedTime
						: v.currentTime || 0;
				if (!isPresentedFrameValid(checkTime, localTime, entry.sourceFps, 0.02, false, v.duration)) {
					issues.push(label + " seek drift");
				}
			}
		}
		return issues;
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
		registerMediaVideo,
		createTransitionBridge(config) {
			const cross = Math.max(0.04, Math.min(0.5, Number(config.crossfadeSec ?? 0.18)));
			const seg = config.segments;
			const resolveEl = (ref) => (typeof ref === "string" ? document.querySelector(ref) : ref);
			const metalVideo = resolveEl(config.metalVideo);
			const canvasEl = resolveEl(config.canvas);
			const demoEl = resolveEl(config.demoVideo);
			const speakerEl = resolveEl(config.speaker);
			const hasDemo =
				Number.isFinite(seg.demoStartSec) &&
				Number.isFinite(seg.demoEndSec) &&
				seg.demoEndSec > seg.demoStartSec;
			// Unified master-video reuse detection that produces identical behavior
			// whether called before or after DOMContentLoaded.
			const demoIsMaster = isMasterVideo(demoEl);
			const speakerIsMaster = isMasterVideo(speakerEl);
			const reuseBaseVideo =
				Boolean(config.reuseBaseVideoForDemo) ||
				demoIsMaster ||
				(Boolean(demoEl) && demoEl === speakerEl) ||
				(!demoEl && speakerIsMaster);

			const mStart = seg.metalStartSec;
			const mEnd = seg.metalEndSec;
			const dStart = hasDemo ? seg.demoStartSec : mEnd;
			const dEnd = hasDemo ? seg.demoEndSec : mEnd;
			const activeEnd = hasDemo ? Math.max(mEnd, dEnd) : mEnd;
			const retAtCfg = Number.isFinite(seg.returnSec)
				? Math.max(seg.returnSec, activeEnd)
				: activeEnd;
			let metalVisibleEnd = mEnd;
			let demoVisibleEnd = dEnd;
			if (!hasDemo) {
				metalVisibleEnd = retAtCfg;
			} else if (dStart > mEnd) {
				metalVisibleEnd = mEnd;
				demoVisibleEnd = retAtCfg;
			} else {
				const handoffStart = Math.max(mStart, Math.min(mEnd, dStart));
				const overlap = Math.max(0, Math.min(mEnd, dEnd) - handoffStart);
				const handoffSpan =
					overlap > 0 ? Math.min(cross, overlap) : Math.min(cross, Math.max(0.001, dEnd - dStart));
				const handoffEnd = handoffStart + handoffSpan;
				metalVisibleEnd = dEnd < mEnd ? retAtCfg : Math.max(mEnd, handoffEnd);
				demoVisibleEnd = dEnd < mEnd ? Math.max(dEnd, handoffEnd) : retAtCfg;
			}

			const metalSourceFps =
				Number.isFinite(Number(config.metalFps ?? seg.metalFps)) &&
				Number(config.metalFps ?? seg.metalFps) > 0
					? Number(config.metalFps ?? seg.metalFps)
					: undefined;
			const demoSourceFps =
				Number.isFinite(Number(config.demoFps ?? seg.demoFps)) &&
				Number(config.demoFps ?? seg.demoFps) > 0
					? Number(config.demoFps ?? seg.demoFps)
					: undefined;

			if (metalVideo && !isMasterVideo(metalVideo)) {
				metalVideo.muted = true;
				registerMediaVideo(metalVideo, {
					startSec: seg.metalStartSec,
					endSec: seg.metalEndSec,
					visibleEndSec: metalVisibleEnd,
					sourceFps: metalSourceFps,
					loop: false,
					muted: true,
				});
			}
			// Never register the master base-video or shared speaker element as an auxiliary track.
			if (
				demoEl &&
				!demoIsMaster &&
				demoEl !== speakerEl &&
				demoEl.tagName === "VIDEO" &&
				hasDemo
			) {
				demoEl.muted = true;
				registerMediaVideo(demoEl, {
					startSec: seg.demoStartSec,
					endSec: seg.demoEndSec,
					visibleEndSec: demoVisibleEnd,
					sourceFps: demoSourceFps,
					loop: false,
					muted: true,
				});
			}

			// Capture the speaker's PiP geometry on a shared WeakMap keyed by speakerEl
			// right before transitioning into fullscreen-demo, so multiple sibling bridges
			// sharing the same speaker never overwrite the saved PiP geometry with "100%".

			function evalState(t) {
				const mStart = seg.metalStartSec;
				const mEnd = seg.metalEndSec;
				const dStart = hasDemo ? seg.demoStartSec : mEnd;
				const dEnd = hasDemo ? seg.demoEndSec : mEnd;
				const activeEnd = hasDemo ? Math.max(mEnd, dEnd) : mEnd;
				const retAt = Number.isFinite(seg.returnSec) ? Math.max(seg.returnSec, activeEnd) : activeEnd;

				let canvasOpacity = 1;
				let metalOpacity = 0;
				let demoOpacity = 0;

				if (!hasDemo) {
					// Single Metal segment [mStart, retAt]
					if (t >= mStart && t < retAt) {
						const span = Math.max(0.001, retAt - mStart);
						const enterSpan = Math.min(cross, span * 0.5);
						const exitSpan = Math.min(cross, span * 0.5);
						const enter = ease.clamp((t - mStart) / enterSpan);
						const exit = t > retAt - exitSpan ? ease.clamp((retAt - t) / exitSpan) : 1;
						metalOpacity = Math.min(enter, exit);
						canvasOpacity = 1 - metalOpacity;
					}
				} else if (dStart > mEnd) {
					// Disjoint gap between Metal [mStart, mEnd] and Demo [dStart, retAt]
					if (t >= mStart && t < mEnd) {
						const span = Math.max(0.001, mEnd - mStart);
						const f = Math.min(cross, span * 0.5);
						metalOpacity = Math.min(ease.clamp((t - mStart) / f), ease.clamp((mEnd - t) / f));
						canvasOpacity = 1 - metalOpacity;
					} else if (t >= dStart && t < retAt) {
						const span = Math.max(0.001, retAt - dStart);
						const enterSpan = Math.min(cross, span * 0.5);
						const exitSpan = Math.min(cross, span * 0.5);
						const enter = ease.clamp((t - dStart) / enterSpan);
						const exit = t > retAt - exitSpan ? ease.clamp((retAt - t) / exitSpan) : 1;
						demoOpacity = Math.min(enter, exit);
						canvasOpacity = 1 - demoOpacity;
					}
				} else {
					// Continuous or overlapping handoff (dStart <= mEnd): unified transition
					// across [mStart, retAt] with zero premature canvas flash-back.
					if (t >= mStart && t < retAt) {
						const handoffStart = Math.max(mStart, Math.min(mEnd, dStart));
						const overlap = Math.max(0, Math.min(mEnd, dEnd) - handoffStart);
						const handoffSpan =
							overlap > 0 ? Math.min(cross, overlap) : Math.min(cross, Math.max(0.001, dEnd - dStart));
						const handoffEnd = handoffStart + handoffSpan;
						const enterSpan = Math.min(cross, Math.max(0.001, handoffStart - mStart));
						const exitSpan = Math.min(cross, Math.max(0.001, retAt - handoffEnd));

						if (t < handoffStart) {
							// Canvas -> Metal entrance + Metal solo body
							metalOpacity = ease.clamp((t - mStart) / enterSpan);
							canvasOpacity = 1 - metalOpacity;
							demoOpacity = 0;
						} else if (t < handoffEnd) {
							// Smooth Metal -> Demo handoff (canvas strictly 0)
							const p = ease.clamp((t - handoffStart) / Math.max(0.001, handoffSpan));
							metalOpacity = 1 - p;
							demoOpacity = p;
							canvasOpacity = 0;
						} else if (t < retAt - exitSpan) {
							// Demo solo body (and optional hold until explicit returnSec)
							const demoFinishedBeforeMetal = dEnd < mEnd && t >= dEnd;
							if (demoFinishedBeforeMetal) {
								metalOpacity = 1;
								demoOpacity = 0;
							} else {
								metalOpacity = 0;
								demoOpacity = 1;
							}
							canvasOpacity = 0;
						} else {
							// Final exit into canvas ending cleanly at retAt
							const exit = ease.clamp((retAt - t) / Math.max(0.001, exitSpan));
							const lastIsMetal = dEnd < mEnd;
							if (lastIsMetal) {
								metalOpacity = exit;
								demoOpacity = 0;
							} else {
								metalOpacity = 0;
								demoOpacity = exit;
							}
							canvasOpacity = 1 - exit;
						}
					}
				}

				let speakerMode = "pip"; // "pip" | "hidden" | "fullscreen-demo"
				if (reuseBaseVideo && demoOpacity > 0.001) {
					speakerMode = "fullscreen-demo";
				} else if (metalOpacity > 0.001 || demoOpacity > 0.001) {
					speakerMode = "hidden";
				}

				return {
					canvasOpacity: ease.clamp(canvasOpacity),
					metalOpacity: ease.clamp(metalOpacity),
					demoOpacity: ease.clamp(demoOpacity),
					speakerVisible: speakerMode !== "hidden",
					speakerMode,
				};
			}

			const bridgeRecord = {
				evalState,
				canvasEl,
				speakerEl,
			};
			transitionBridges.push(bridgeRecord);

			function aggregateSharedState(t, filterFn) {
				let canvasOpacity = 1;
				let metalOpacity = 0;
				let demoOpacity = 0;
				let speakerMode = "pip";
				for (const rec of transitionBridges) {
					if (filterFn && !filterFn(rec)) continue;
					const s = rec.evalState(t);
					canvasOpacity = Math.min(canvasOpacity, s.canvasOpacity);
					metalOpacity = Math.max(metalOpacity, s.metalOpacity);
					demoOpacity = Math.max(demoOpacity, s.demoOpacity);
					if (s.speakerMode === "fullscreen-demo") {
						speakerMode = "fullscreen-demo";
					} else if (s.speakerMode === "hidden" && speakerMode !== "fullscreen-demo") {
						speakerMode = "hidden";
					}
				}
				return {
					canvasOpacity: ease.clamp(canvasOpacity),
					metalOpacity: ease.clamp(metalOpacity),
					demoOpacity: ease.clamp(demoOpacity),
					speakerVisible: speakerMode !== "hidden",
					speakerMode,
				};
			}

			return {
				evalState,
				destroy() {
					const idx = transitionBridges.indexOf(bridgeRecord);
					if (idx >= 0) transitionBridges.splice(idx, 1);
				},
				render(t) {
					const st = evalState(t);
					const sharedAll = aggregateSharedState(t, null);
					const swarmManagesSpeaker =
						speakerEl instanceof HTMLElement &&
						Boolean(window.__zakiIsSwarmSpeaker?.(speakerEl));

					if (canvasEl instanceof HTMLElement) {
						const sharedCanvas = aggregateSharedState(t, (r) => r.canvasEl === canvasEl);
						canvasEl.style.opacity = String(sharedCanvas.canvasOpacity);
						canvasEl.style.visibility = sharedCanvas.canvasOpacity > 0.001 ? "visible" : "hidden";
					}
					if (metalVideo instanceof HTMLElement) {
						metalVideo.style.opacity = String(st.metalOpacity);
						metalVideo.style.visibility = st.metalOpacity > 0.001 ? "visible" : "hidden";
					}
					if (demoEl instanceof HTMLElement && !reuseBaseVideo && demoEl !== speakerEl) {
						demoEl.style.opacity = String(st.demoOpacity);
						demoEl.style.visibility = st.demoOpacity > 0.001 ? "visible" : "hidden";
					}
					if (speakerEl instanceof HTMLElement) {
						const sharedSpeaker = aggregateSharedState(t, (r) => r.speakerEl === speakerEl);
						if (sharedSpeaker.speakerMode === "fullscreen-demo") {
							if (!swarmManagesSpeaker && !savedSpeakerStyles.has(speakerEl)) {
								savedSpeakerStyles.set(speakerEl, {
									left: speakerEl.style.left || "",
									top: speakerEl.style.top || "",
									width: speakerEl.style.width || "",
									height: speakerEl.style.height || "",
									transform: speakerEl.style.transform || "",
									zIndex: speakerEl.style.zIndex || "",
								});
							}
							speakerEl.style.visibility = "visible";
							speakerEl.style.opacity = String(Math.max(sharedSpeaker.demoOpacity, 0.001));
							speakerEl.style.left = "0px";
							speakerEl.style.top = "0px";
							speakerEl.style.width = "100%";
							speakerEl.style.height = "100%";
							speakerEl.style.transform = "none";
							speakerEl.style.zIndex = "6";
						} else if (sharedSpeaker.speakerMode === "hidden") {
							if (swarmManagesSpeaker) {
								savedSpeakerStyles.delete(speakerEl);
							} else {
								const prevStyle = savedSpeakerStyles.get(speakerEl);
								if (prevStyle) {
									Object.assign(speakerEl.style, prevStyle);
									savedSpeakerStyles.delete(speakerEl);
								}
							}
							speakerEl.style.opacity = "0";
							speakerEl.style.visibility = "hidden";
						} else {
							if (swarmManagesSpeaker) {
								savedSpeakerStyles.delete(speakerEl);
								speakerEl.style.zIndex = "";
								speakerEl.style.opacity = "1";
								speakerEl.style.visibility = "";
							} else {
								const prevStyle = savedSpeakerStyles.get(speakerEl);
								if (prevStyle) {
									Object.assign(speakerEl.style, prevStyle);
									savedSpeakerStyles.delete(speakerEl);
								}
								speakerEl.style.opacity = "1";
								speakerEl.style.visibility = "";
							}
						}
					}
					// Synchronize CursorSwarm overlay canvas & speaker layout AFTER speaker state is
					// cleared so returning to PiP across zones immediately applies the zone's live layout.
					window.__zakiSetSwarmBridgeState?.(sharedAll, t);
					return st;
				},
			};
		},
		createFallback3DStage(options) {
			const container =
				typeof options.container === "string"
					? document.querySelector(options.container)
					: options.container;
			if (!(container instanceof HTMLElement)) {
				throw new Error("ZakiVFX.createFallback3DStage: missing container element");
			}
			const startSec = Number(options.startSec ?? 0);
			const endSec = Number(options.endSec ?? Math.max(startSec + 3, getDuration() || 3));
			const carrier = options.carrier || "glass-card";
			const rig = options.rig || "flip-reveal";
			const bg = options.bg || "#0D0E12";
			const accent = options.accent || "#0D99FF";
			const root = document.createElement("div");
			root.dataset.zakiFallback3d = carrier;
			Object.assign(root.style, {
				position: "absolute",
				inset: "0",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				perspective: "1200px",
				background: "radial-gradient(circle at 50% 45%, #1a1d26 0%, " + bg + " 70%)",
				overflow: "hidden",
			});
			const card = document.createElement("div");
			const isPortraitCarrier = carrier === "iphone" || carrier === "book-cover";
			Object.assign(card.style, {
				position: "relative",
				width: isPortraitCarrier ? "34%" : "62%",
				aspectRatio: carrier === "iphone" ? "9 / 19.5" : carrier === "book-cover" ? "0.72 / 1" : carrier === "ai-chip" ? "1 / 1" : "16 / 10",
				borderRadius: carrier === "iphone" ? "36px" : carrier === "book-cover" ? "8px" : "20px",
				border: "2px solid rgba(255,255,255,0.22)",
				boxShadow: "0 30px 90px rgba(0,0,0,0.65), inset 0 1px 0 rgba(255,255,255,0.35)",
				background: "#12151c",
				transformStyle: "preserve-3d",
				overflow: "hidden",
			});
			if (options.textureUrl) {
				const img = document.createElement("img");
				img.src = options.textureUrl;
				Object.assign(img.style, {
					width: "100%",
					height: "100%",
					objectFit: "cover",
					display: "block",
				});
				card.append(img);
			}
			const sheen = document.createElement("div");
			Object.assign(sheen.style, {
				position: "absolute",
				inset: "0",
				pointerEvents: "none",
				background:
					"linear-gradient(115deg, transparent 25%, rgba(255,255,255,0.28) 48%, " +
					accent +
					"33 54%, transparent 72%)",
			});
			card.append(sheen);
			root.append(card);
			container.append(root);
			return {
				element: root,
				render(t) {
					const active = t >= startSec && t <= endSec;
					root.style.visibility = active ? "visible" : "hidden";
					const p = ease.progress(t, startSec, endSec);
					const e = ease.inOutCubic(p);
					let ry = 0;
					let rx = 0;
					let sc = 1;
					if (rig === "flip-reveal") {
						ry = ease.lerp(165, 6, ease.outCubic(p));
						rx = ease.lerp(-14, 3, e);
						sc = ease.lerp(0.84, 1, ease.outCubic(p));
					} else if (rig === "macro-pullback") {
						ry = ease.lerp(-22, 8, e);
						rx = ease.lerp(14, 4, e);
						sc = ease.lerp(1.55, 0.96, e);
					} else if (rig === "orbit-hero") {
						ry = ease.lerp(-20, 20, e);
						rx = ease.lerp(6, 3, Math.sin(p * Math.PI));
					} else if (rig === "float-tilt") {
						ry = Math.sin(p * Math.PI * 2) * 8;
						rx = Math.cos(p * Math.PI * 2) * 4;
					} else {
						ry = ease.lerp(10, 0, ease.outCubic(p));
						sc = ease.lerp(1, 2.6, p * p);
					}
					card.style.transform =
						"rotateY(" + ry.toFixed(2) + "deg) rotateX(" + rx.toFixed(2) + "deg) scale(" + sc.toFixed(3) + ")";
					sheen.style.transform = "translateX(" + ease.lerp(-120, 120, e).toFixed(1) + "%)";
					return { active, progress: p, rotateY: ry, rotateX: rx, scale: sc };
				},
			};
		},
		getRegisteredMediaVideos: () =>
			registeredMediaVideos.map((e) => ({
				startSec: e.startSec,
				endSec: e.endSec,
				loop: e.loop,
			})),
		onFrame(fn) {
			if (typeof fn === "function") frameCallbacks.push(fn);
		},
	};
})();
${cursorSwarmScript}
`;

export interface ExportSceneToMp4Options {
	sceneHtmlPath: string;
	baseCutPath: string;
	destinationPath: string;
	ffmpegPath: string;
	width: number;
	height: number;
	fps: number;
	/** Exact rational frame rate string from ffprobe (e.g. "30000/1001", "60000/1001"). */
	sourceFpsRational?: string;
	/** Optional explicit target frame rate policy: "source" (default), 30, 60, or exact rate. */
	fpsPolicy?: "source" | "30" | "60" | number;
	durationSec: number;
	hasAudio: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: { frame: number; totalFrames: number; percent: number }) => void;
}

export interface ResolvedExportFps {
	numeric: number;
	ffmpegRate: string;
}

export interface SceneRequestPolicyOptions {
	sceneHtmlPath: string;
	baseCutPath: string;
	frozenRuntimePath: string | null;
}

export type SceneRequestDecision =
	| { allow: true; redirectURL?: string }
	| { allow: false; reason: string };

/**
 * Pure request guard shared by export, inspection, and region capture windows.
 * Combines strict archived-asset allowlisting with exact single-project frozen
 * runtime redirection so neither overwrites the other and cross-project leaks
 * or external network fetches are always rejected.
 */
export function createSceneRequestPolicy(
	options: SceneRequestPolicyOptions,
): (requestUrl: string) => SceneRequestDecision {
	const sceneDir = path.resolve(path.dirname(options.sceneHtmlPath)) + path.sep;
	const baseCutFile = path.resolve(options.baseCutPath);
	const projectSharedRuntime = path.resolve(path.dirname(baseCutFile), "scene-runtime.js");
	const frozenFile = options.frozenRuntimePath ? path.resolve(options.frozenRuntimePath) : null;
	const frozenUrl = frozenFile ? pathToFileURL(frozenFile).toString() : undefined;

	return (requestUrl: string): SceneRequestDecision => {
		if (/^(data|blob|about):/.test(requestUrl)) {
			return { allow: true };
		}
		if (!requestUrl.startsWith("file:")) {
			return { allow: false, reason: "使用了未归档的外部资源，请将资源放入 output/ 并相对引用" };
		}
		let filePath: string;
		try {
			filePath = path.resolve(fileURLToPath(requestUrl));
		} catch {
			return { allow: false, reason: "无效的文件资源地址" };
		}
		if (filePath === projectSharedRuntime) {
			return frozenUrl ? { allow: true, redirectURL: frozenUrl } : { allow: true };
		}
		if (
			filePath.startsWith(sceneDir) ||
			filePath === baseCutFile ||
			(frozenFile !== null && filePath === frozenFile)
		) {
			return { allow: true };
		}
		return { allow: false, reason: "使用了未归档的外部资源，请将资源放入 output/ 并相对引用" };
	};
}

function attachIsolatedSceneRequestGuard(
	win: BrowserWindow,
	policy: (requestUrl: string) => SceneRequestDecision,
	onBlocked?: (reason: string) => void,
): () => void {
	const webRequest = win.webContents?.session?.webRequest;
	if (!webRequest) return () => undefined;
	webRequest.onBeforeRequest((details, callback) => {
		const decision = policy(details.url);
		if (!decision.allow) {
			onBlocked?.(decision.reason);
			callback({ cancel: true });
			return;
		}
		if (decision.redirectURL) {
			callback({ redirectURL: decision.redirectURL });
			return;
		}
		callback({});
	});
	return () => {
		try {
			if (!win.isDestroyed()) {
				win.webContents.session.webRequest.onBeforeRequest(null);
			}
		} catch {
			// ignore already destroyed session
		}
	};
}

interface SeekAndRenderResult {
	ok: boolean;
	errors?: Array<{ label: string; reason: string; targetSec: number; actualSec: number }>;
	fastPathCount?: number;
}

export function assertSeekAndRenderResult(result: unknown, targetSec: number): void {
	if (result === true) return;
	if (result && typeof result === "object" && "ok" in result) {
		const r = result as SeekAndRenderResult;
		if (r.ok) return;
		const details = (r.errors ?? [])
			.map((e) => `${e.label}@${e.targetSec.toFixed(3)}s(${e.reason}, actual=${e.actualSec})`)
			.join("; ");
		throw new Error(`帧同步失败 (${targetSec.toFixed(3)}s): ${details || "媒体未就绪"}`);
	}
	throw new Error(`帧同步失败 (${targetSec.toFixed(3)}s): 渲染器返回异常结果`);
}

/**
 * Resolves export frame rate while preserving existing project defaults.
 * Preserves canonical fractional NTSC rates (23.976, 29.97, 59.94) and exact
 * rational ffprobe strings when policy is "source".
 */
export function resolveExportFps(
	sourceFps: number,
	policy: ExportSceneToMp4Options["fpsPolicy"] = "source",
	sourceFpsRational?: string,
): ResolvedExportFps {
	if (policy === "source" && sourceFpsRational && /^\d+\/\d+$/.test(sourceFpsRational.trim())) {
		const [num, den] = sourceFpsRational.trim().split("/").map(Number);
		if (num > 0 && den > 0) {
			const val = num / den;
			if (val >= 15 && val <= 60) {
				if (den === 1) return { numeric: num, ffmpegRate: String(num) };
				return { numeric: val, ffmpegRate: `${num}/${den}` };
			}
		}
	}
	let raw = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 30;
	if (policy === "30") raw = 30;
	else if (policy === "60") raw = 60;
	else if (typeof policy === "number" && Number.isFinite(policy) && policy > 0) raw = policy;

	const clamped = Math.max(15, Math.min(60, raw));
	if (Math.abs(clamped - 23.976) < 0.02) return { numeric: 24000 / 1001, ffmpegRate: "24000/1001" };
	if (Math.abs(clamped - 29.97) < 0.02) return { numeric: 30000 / 1001, ffmpegRate: "30000/1001" };
	if (Math.abs(clamped - 59.94) < 0.02) return { numeric: 60000 / 1001, ffmpegRate: "60000/1001" };
	const rounded = Math.round(clamped);
	return { numeric: rounded, ffmpegRate: String(rounded) };
}

export function sceneAudioArgs(base: string | null, wav: string | null): string[] {
	if (!wav) return base ? ["-i", base, "-map", "0:v:0", "-map", "1:a:0?"] : ["-map", "0:v:0"];
	if (!base) return ["-i", wav, "-map", "0:v:0", "-map", "1:a:0"];
	// Keep the original voice level. Pad short audio to the exact SFX timeline.
	return [
		"-i",
		base,
		"-i",
		wav,
		"-filter_complex",
		"[1:a:0]apad[voice];[2:a:0][voice]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97:level=false:latency=1[mix]",
		"-map",
		"0:v:0",
		"-map",
		"[mix]",
	];
}

/**
 * Renders an interactive `scene.html` frame-by-frame inside a hidden offscreen
 * Electron BrowserWindow and pipes PNG frames directly into FFmpeg with the
 * original `base-cut.mp4` audio track.
 */
export async function exportVfxSceneToMp4(options: ExportSceneToMp4Options): Promise<void> {
	const width = Math.max(320, Math.round(options.width / 2) * 2);
	const height = Math.max(240, Math.round(options.height / 2) * 2);
	const resolvedFps = resolveExportFps(
		options.fps || 30,
		options.fpsPolicy,
		options.sourceFpsRational,
	);
	const fps = resolvedFps.numeric;
	const durationSec = Math.max(0.1, options.durationSec);
	const totalFrames = Math.max(1, Math.ceil(durationSec * fps));

	const tempOutPath = `${options.destinationPath}.rendering.${Date.now()}.mp4`;

	let encoder: ReturnType<typeof spawn> | undefined;
	let wavPath: string | null = null;
	let disposeGuard: (() => void) | undefined;
	const assertNotAborted = () => {
		if (options.signal?.aborted) {
			throw new Error("导出已取消");
		}
	};
	const onAbortSignal = () => {
		try {
			encoder?.stdin?.end();
			encoder?.kill("SIGTERM");
		} catch {
			// ignore
		}
	};
	options.signal?.addEventListener("abort", onAbortSignal, { once: true });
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
			partition: "vfx-export-" + randomBytes(12).toString("hex"),
			contextIsolation: false,
			nodeIntegration: false,
			webSecurity: false,
		},
	});

	try {
		assertNotAborted();
		win.setContentSize(width, height);
		const frozenRuntime = await resolveFrozenRuntimePath(options.sceneHtmlPath);
		const policy = createSceneRequestPolicy({
			sceneHtmlPath: options.sceneHtmlPath,
			baseCutPath: options.baseCutPath,
			frozenRuntimePath: frozenRuntime,
		});
		disposeGuard = attachIsolatedSceneRequestGuard(win, policy);
		const sceneUrl = pathToFileURL(options.sceneHtmlPath);
		sceneUrl.searchParams.set("video", pathToFileURL(options.baseCutPath).toString());
		sceneUrl.searchParams.set("mode", "export");
		sceneUrl.searchParams.set("duration", durationSec.toFixed(4));
		sceneUrl.searchParams.set("width", String(width));
		sceneUrl.searchParams.set("height", String(height));
		sceneUrl.searchParams.set("sourceFps", String(options.fps || 30));

		const ffCaps = await probeVfxFfmpegCapabilities(options.ffmpegPath);
		if (!ffCaps.videoCodec) {
			throw new Error(ffCaps.reason ?? "FFmpeg 缺少可用的 H.264 视频编码器");
		}
		if (options.hasAudio && !ffCaps.audioCodec) {
			throw new Error(ffCaps.reason ?? "FFmpeg 缺少可用的 AAC 音频编码器");
		}

		await win.loadURL(sceneUrl.toString());
		assertNotAborted();
		// Ensure fonts and initial scripts settle
		await win.webContents.executeJavaScript(
			`document.fonts ? document.fonts.ready.then(() => true) : true`,
		);
		assertNotAborted();

		const events = parseSwarmEvents(
			await win.webContents.executeJavaScript("window.__zakiCollectSfxEvents?.() || []"),
			durationSec,
		);
		if (events.length) {
			if (!ffCaps.audioCodec) {
				throw new Error(ffCaps.reason ?? "FFmpeg 缺少可用的 AAC 音频编码器以导出离线音效");
			}
			if (options.hasAudio && !ffCaps.audioMix) {
				throw new Error(ffCaps.reason ?? "FFmpeg 缺少双轨混音所需滤镜 (amix/alimiter/apad)");
			}
			wavPath = tempOutPath + "." + randomBytes(8).toString("hex") + ".wav";
			await writeSwarmWav(wavPath, events, durationSec, options.signal);
		}
		assertNotAborted();
		const videoCodec = ffCaps.videoCodec;
		const ffArgs = [
			"-y",
			"-f",
			"image2pipe",
			"-vcodec",
			"png",
			"-framerate",
			resolvedFps.ffmpegRate,
			"-i",
			"-",
		];
		ffArgs.push(...sceneAudioArgs(options.hasAudio ? options.baseCutPath : null, wavPath));
		ffArgs.push(...buildH264EncodeArgs(videoCodec, "final-export"), "-r", resolvedFps.ffmpegRate);
		if (options.hasAudio || wavPath) {
			ffArgs.push(...buildAacEncodeArgs(ffCaps.audioCodec ?? "aac"), "-shortest");
		}
		ffArgs.push("-movflags", "+faststart", tempOutPath);

		const ffmpeg = spawn(options.ffmpegPath, ffArgs, { stdio: ["pipe", "ignore", "pipe"] });
		encoder = ffmpeg;
		let ffStderr = "";
		ffmpeg.stderr.setEncoding("utf8");
		ffmpeg.stderr.on("data", (chunk: string) => {
			ffStderr = (ffStderr + chunk).slice(-4000);
		});

		// The encoder may reject a filter or exit while a frame is still rendering.
		// Observe pipe errors immediately, including when waiting on backpressure.
		let failure: Error | undefined;
		const ffClosed = new Promise<void>((resolve) => {
			const fail = (error: Error) => {
				failure = error;
				resolve();
			};
			ffmpeg.once("error", fail);
			ffmpeg.stdin.on("error", fail);
			ffmpeg.once("close", (code) => {
				if (code !== 0) failure = new Error(`FFmpeg export exited ${code}: ${ffStderr.trim()}`);
				resolve();
			});
		});

		for (let frame = 0; frame < totalFrames; frame += 1) {
			assertNotAborted();
			const t = frame / fps;
			const seekResult = await win.webContents.executeJavaScript(
				`typeof window.__zakiSeekAndRender === "function" ? window.__zakiSeekAndRender(${t.toFixed(6)}) : Promise.resolve({ ok: false, errors: [{ label: "runtime", reason: "missing_seek_hook", targetSec: ${t.toFixed(6)}, actualSec: NaN }] })`,
			);
			assertNotAborted();
			assertSeekAndRenderResult(seekResult, t);
			const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
			assertNotAborted();
			const pngBuf = image.toPNG();
			if (failure) throw failure;
			if (!ffmpeg.stdin.write(pngBuf)) {
				await once(ffmpeg.stdin, "drain");
			}
			assertNotAborted();
			if (frame === 0 || frame === totalFrames - 1 || frame % 5 === 0) {
				options.onProgress?.({
					frame: frame + 1,
					totalFrames,
					percent: Math.min(99, Math.round(((frame + 1) / totalFrames) * 100)),
				});
			}
			assertNotAborted();
		}

		assertNotAborted();
		ffmpeg.stdin.end();
		await ffClosed;
		assertNotAborted();
		if (failure) throw failure;
		assertNotAborted();
		await fs.rename(tempOutPath, options.destinationPath);
		options.onProgress?.({ frame: totalFrames, totalFrames, percent: 100 });
	} catch (err) {
		try {
			encoder?.stdin?.end();
			encoder?.kill("SIGTERM");
		} catch {
			// ignore
		}
		await fs.rm(tempOutPath, { force: true }).catch(() => {
			// ignore cleanup error
		});
		throw err;
	} finally {
		options.signal?.removeEventListener("abort", onAbortSignal);
		disposeGuard?.();
		if (wavPath) await fs.rm(wavPath, { force: true }).catch(() => undefined);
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
	/** Source master frame rate so frame-interval verification matches export. */
	fps?: number;
	sourceFps?: number;
	times: number[];
	inspection?: {
		signal: AbortSignal;
		storyboard?: unknown;
		onProbe: (probe: FrameProbe) => void;
		onDiagnostics?: (
			diagnostics: Array<{
				code: string;
				severity: string;
				zoneId?: string;
				elementId?: string;
				message: string;
			}>,
		) => void;
	};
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
	let disposeGuard: (() => void) | undefined;
	const results: Array<{ timeSec: number; filePath: string }> = [];
	try {
		win.setContentSize(width, height);
		const frozenRuntime = await resolveFrozenRuntimePath(options.sceneHtmlPath);
		const policy = createSceneRequestPolicy({
			sceneHtmlPath: options.sceneHtmlPath,
			baseCutPath: options.baseCutPath,
			frozenRuntimePath: frozenRuntime,
		});
		if (inspection) {
			win.webContents.on("console-message", (event) => {
				if (event.level === "error" && errors.size < 6) errors.add(event.message.slice(0, 240));
			});
		}
		disposeGuard = attachIsolatedSceneRequestGuard(win, policy, (reason) => {
			if (inspection && errors.size < 6) errors.add(reason);
		});
		const sceneUrl = pathToFileURL(options.sceneHtmlPath);
		sceneUrl.searchParams.set("video", pathToFileURL(options.baseCutPath).toString());
		sceneUrl.searchParams.set("mode", "export");
		sceneUrl.searchParams.set("duration", durationSec.toFixed(4));
		sceneUrl.searchParams.set("width", String(rawW));
		sceneUrl.searchParams.set("height", String(rawH));
		const snapshotSourceFps = options.sourceFps ?? options.fps;
		if (snapshotSourceFps && Number.isFinite(snapshotSourceFps) && snapshotSourceFps > 0) {
			sceneUrl.searchParams.set("sourceFps", String(snapshotSourceFps));
		}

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
			const seekResult = await win.webContents.executeJavaScript(
				`typeof window.__zakiSeekAndRender === "function" ? window.__zakiSeekAndRender(${t.toFixed(4)}) : Promise.resolve({ ok: false, errors: [{ label: "runtime", reason: "missing_seek_hook", targetSec: ${t.toFixed(4)}, actualSec: NaN }] })`,
			);
			assertSeekAndRenderResult(seekResult, t);
			if (inspection) {
				const mediaIssues = (await win.webContents.executeJavaScript(
					`window.__zakiCheckMediaReady ? window.__zakiCheckMediaReady(${t.toFixed(4)}) : []`,
				)) as string[];
				const imagesOk = await win.webContents.executeJavaScript(
					`[...document.images].every(im => !im.currentSrc || im.naturalWidth > 0)`,
				);
				if (mediaIssues.length || !imagesOk || errors.size)
					throw new Error(
						t +
							"s 母带定位、素材或场景渲染失败 " +
							[...mediaIssues, ...(imagesOk ? [] : ["image broken"]), ...errors].join(" / "),
					);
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
		if (inspection?.onDiagnostics) {
			const sbArg =
				inspection.storyboard !== undefined ? JSON.stringify(inspection.storyboard) : "undefined";
			const diags = await win.webContents.executeJavaScript(
				`window.__zakiCollectSwarmDiagnostics ? window.__zakiCollectSwarmDiagnostics(${sbArg}) : []`,
			);
			if (Array.isArray(diags) && diags.length) {
				inspection.onDiagnostics(diags);
			}
		}
		return results;
	} finally {
		disposeGuard?.();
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
	fps?: number;
	sourceFps?: number;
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
			const annSourceFps = options.sourceFps ?? options.fps;
			if (annSourceFps && Number.isFinite(annSourceFps) && annSourceFps > 0) {
				sceneUrl.searchParams.set("sourceFps", String(annSourceFps));
			}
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

export interface CaptureCanvasRegionOptions {
	sceneHtmlPath: string;
	baseCutPath: string;
	outputPngPath: string;
	width: number;
	height: number;
	durationSec: number;
	fps?: number;
	sourceFps?: number;
	timeSec: number;
	zoneId?: string;
	crop?: { x: number; y: number; width: number; height: number };
	excludeCursors?: boolean;
	excludeRulers?: boolean;
	excludeSpeaker?: boolean;
	targetUv?: { u0: number; v0: number; u1: number; v1: number };
}

export interface CaptureCanvasRegionResult {
	pngPath: string;
	metadataPath: string;
	pngSha256: string;
	timeSec: number;
	zoneId: string | null;
	worldBounds: { x: number; y: number; w: number; h: number } | null;
	camera: { x: number; y: number; zoom: number } | null;
	crop: { x: number; y: number; width: number; height: number };
	targetUv: { u0: number; v0: number; u1: number; v1: number };
	excluded: { cursors: boolean; rulers: boolean; speaker: boolean };
}

/**
 * Projects a CursorSwarm world-space bounding box into logical viewport pixel
 * coordinates using the camera pose at the target timestamp.
 * Returns `null` when the projected box has no valid intersection with the viewport.
 */
export function projectWorldBoundsToViewportCrop(
	worldBounds: { x: number; y: number; w: number; h: number },
	camera: { x: number; y: number; zoom: number },
	viewportW: number,
	viewportH: number,
): { x: number; y: number; width: number; height: number } | null {
	if (
		!Number.isFinite(worldBounds.w) ||
		!Number.isFinite(worldBounds.h) ||
		worldBounds.w <= 0 ||
		worldBounds.h <= 0
	) {
		return null;
	}
	const z = Math.max(0.01, camera.zoom);
	const left = (worldBounds.x - camera.x) * z + viewportW / 2;
	const top = (worldBounds.y - camera.y) * z + viewportH / 2;
	const right = left + worldBounds.w * z;
	const bottom = top + worldBounds.h * z;
	const ix1 = Math.max(0, Math.floor(left));
	const iy1 = Math.max(0, Math.floor(top));
	const ix2 = Math.min(viewportW, Math.ceil(right));
	const iy2 = Math.min(viewportH, Math.ceil(bottom));
	if (ix2 - ix1 < 2 || iy2 - iy1 < 2) {
		return null;
	}
	return { x: ix1, y: iy1, width: ix2 - ix1, height: iy2 - iy1 };
}

/**
 * Phase D helper: captures a high-resolution PNG of a specific canvas region
 * at an exact absolute timestamp, optionally hiding cursors, rulers, and speaker
 * PiP, converting world zone bounds into exact viewport crop coordinates, and
 * writing adjacent metadata (zone, camera, crop, target UV, timestamp) for
 * seamless handoff into a Metal 3D carrier.
 */
export async function captureCanvasRegionToPng(
	options: CaptureCanvasRegionOptions & { workspaceDir?: string },
): Promise<CaptureCanvasRegionResult> {
	const width = Math.max(320, Math.round(options.width / 2) * 2);
	const height = Math.max(240, Math.round(options.height / 2) * 2);
	const durationSec = Math.max(0.1, options.durationSec);
	const timeSec = Math.max(0, Math.min(options.timeSec, Math.max(0, durationSec - 0.01)));
	const excludeCursors = options.excludeCursors ?? true;
	const excludeRulers = options.excludeRulers ?? true;
	const excludeSpeaker = options.excludeSpeaker ?? true;

	const metadataPath = `${options.outputPngPath}.capture.json`;
	if (options.workspaceDir) {
		const wsResolved = path.resolve(options.workspaceDir);
		const pngRel = path
			.relative(wsResolved, path.resolve(options.outputPngPath))
			.split(path.sep)
			.join("/");
		const metaRel = path.relative(wsResolved, path.resolve(metadataPath)).split(path.sep).join("/");
		await assertSafeWorkspacePath(options.workspaceDir, pngRel, ["work/", "output/assets/"], {
			mustExist: false,
		});
		await assertSafeWorkspacePath(options.workspaceDir, metaRel, ["work/", "output/assets/"], {
			mustExist: false,
		});
	}

	await fs.mkdir(path.dirname(options.outputPngPath), { recursive: true });
	let disposeGuard: (() => void) | undefined;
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
			partition: "vfx-region-" + randomBytes(12).toString("hex"),
			contextIsolation: false,
			nodeIntegration: false,
			webSecurity: false,
		},
	});

	try {
		win.setContentSize(width, height);
		const frozenRuntime = await resolveFrozenRuntimePath(options.sceneHtmlPath);
		const policy = createSceneRequestPolicy({
			sceneHtmlPath: options.sceneHtmlPath,
			baseCutPath: options.baseCutPath,
			frozenRuntimePath: frozenRuntime,
		});
		disposeGuard = attachIsolatedSceneRequestGuard(win, policy);
		const sceneUrl = pathToFileURL(options.sceneHtmlPath);
		sceneUrl.searchParams.set("video", pathToFileURL(options.baseCutPath).toString());
		sceneUrl.searchParams.set("mode", "export");
		sceneUrl.searchParams.set("duration", durationSec.toFixed(4));
		sceneUrl.searchParams.set("width", String(width));
		sceneUrl.searchParams.set("height", String(height));
		const regionSourceFps = options.sourceFps ?? options.fps;
		if (regionSourceFps && Number.isFinite(regionSourceFps) && regionSourceFps > 0) {
			sceneUrl.searchParams.set("sourceFps", String(regionSourceFps));
		}
		await win.loadURL(sceneUrl.toString());
		await win.webContents.executeJavaScript(
			`document.fonts ? document.fonts.ready.then(() => true) : true`,
		);
		await win.webContents.executeJavaScript(
			`window.__zakiSetSwarmCaptureMode?.(${JSON.stringify({ excludeCursors, excludeRulers, excludeSpeaker })})`,
		);
		const seekResult = await win.webContents.executeJavaScript(
			`typeof window.__zakiSeekAndRender === "function" ? window.__zakiSeekAndRender(${timeSec.toFixed(6)}) : Promise.resolve({ ok: false, errors: [{ label: "runtime", reason: "missing_seek_hook", targetSec: ${timeSec.toFixed(6)}, actualSec: NaN }] })`,
		);
		assertSeekAndRenderResult(seekResult, timeSec);

		let worldBounds: { x: number; y: number; w: number; h: number } | null = null;
		let camera: { x: number; y: number; zoom: number } | null = null;
		let computedCrop = options.crop;
		if (options.zoneId) {
			const geom = (await win.webContents.executeJavaScript(
				`window.__zakiGetSwarmZoneGeometry?.(${JSON.stringify(options.zoneId)}, ${timeSec.toFixed(6)}) || null`,
			)) as {
				bounds: { x: number; y: number; w: number; h: number };
				camera: { x: number; y: number; zoom: number };
			} | null;
			if (!geom?.bounds || !geom?.camera) {
				throw new Error(`Canvas zone "${options.zoneId}" not found at ${timeSec.toFixed(2)}s`);
			}
			worldBounds = geom.bounds;
			camera = geom.camera;
			const projected = projectWorldBoundsToViewportCrop(geom.bounds, geom.camera, width, height);
			if (!projected) {
				throw new Error(
					`Canvas zone "${options.zoneId}" has no intersection with viewport at ${timeSec.toFixed(2)}s`,
				);
			}
			if (!computedCrop) {
				computedCrop = projected;
			}
		}

		let rect: { x: number; y: number; width: number; height: number };
		if (computedCrop) {
			const ix1 = Math.max(0, Math.round(computedCrop.x));
			const iy1 = Math.max(0, Math.round(computedCrop.y));
			const ix2 = Math.min(width, Math.round(computedCrop.x + computedCrop.width));
			const iy2 = Math.min(height, Math.round(computedCrop.y + computedCrop.height));
			if (ix2 - ix1 < 2 || iy2 - iy1 < 2) {
				throw new Error(
					`Capture crop has no valid intersection with viewport (${width}x${height})`,
				);
			}
			rect = { x: ix1, y: iy1, width: ix2 - ix1, height: iy2 - iy1 };
		} else {
			rect = { x: 0, y: 0, width, height };
		}

		const image = await win.webContents.capturePage(rect);
		const pngBytes = image.toPNG();
		const pngSha256 = createHash("sha256").update(pngBytes).digest("hex");
		const stamp = `${Date.now()}.${randomBytes(4).toString("hex")}`;
		const tmpPng = `${options.outputPngPath}.tmp.${stamp}.png`;
		const tmpMeta = `${metadataPath}.tmp.${stamp}.json`;
		const backupPng = `${options.outputPngPath}.bak.${stamp}.png`;
		const targetUv = options.targetUv ?? { u0: 0, v0: 0, u1: 1, v1: 1 };
		const result: CaptureCanvasRegionResult = {
			pngPath: options.outputPngPath,
			metadataPath,
			pngSha256,
			timeSec,
			zoneId: options.zoneId ?? null,
			worldBounds,
			camera,
			crop: rect,
			targetUv,
			excluded: { cursors: excludeCursors, rulers: excludeRulers, speaker: excludeSpeaker },
		};
		let backedUpOldPng = false;
		let replacedPng = false;
		try {
			await fs.writeFile(tmpPng, pngBytes);
			await fs.writeFile(tmpMeta, JSON.stringify(result, null, 2), "utf8");
			try {
				await fs.lstat(options.outputPngPath);
				await fs.rename(options.outputPngPath, backupPng);
				backedUpOldPng = true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			}
			await fs.rename(tmpPng, options.outputPngPath);
			replacedPng = true;
			await fs.rename(tmpMeta, metadataPath);
			if (backedUpOldPng) {
				await fs.rm(backupPng, { force: true }).catch(() => undefined);
			}
		} catch (writeErr) {
			let restoreErr: unknown = null;
			let backupRestored = false;
			if (backedUpOldPng) {
				try {
					await fs.rename(backupPng, options.outputPngPath);
					backupRestored = true;
				} catch (err) {
					restoreErr = err;
				}
			} else if (replacedPng) {
				await fs.rm(options.outputPngPath, { force: true }).catch(() => undefined);
			}
			await fs.rm(tmpPng, { force: true }).catch(() => undefined);
			await fs.rm(tmpMeta, { force: true }).catch(() => undefined);
			if (backupRestored) {
				await fs.rm(backupPng, { force: true }).catch(() => undefined);
			}
			if (restoreErr) {
				const primaryMsg = writeErr instanceof Error ? writeErr.message : String(writeErr);
				const restoreMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
				throw new Error(
					`${primaryMsg} (restore failed: ${restoreMsg}; original image preserved at ${backupPng})`,
				);
			}
			throw writeErr;
		}
		return result;
	} finally {
		disposeGuard?.();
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
	fps?: number;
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
			if (req.method !== "POST" || (req.url !== "/snap" && req.url !== "/capture-region")) {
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
				const parsed = JSON.parse(body) as {
					workspaceDir?: string;
					times?: number[];
					timeSec?: number;
					zoneId?: string;
					crop?: { x: number; y: number; width: number; height: number };
					excludeCursors?: boolean;
					excludeRulers?: boolean;
					excludeSpeaker?: boolean;
					targetUv?: { u0: number; v0: number; u1: number; v1: number };
					out?: string;
				};
				const resolved = parsed.workspaceDir ? path.resolve(parsed.workspaceDir) : "";
				const ctx = this.workspaces.get(resolved);
				if (!ctx) {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: false, error: "Unregistered workspace" }));
					return;
				}
				const sceneHtmlPath = path.join(ctx.workspaceDir, "output", "scene.html");
				const baseCutPath = path.join(ctx.workspaceDir, "input", "base-cut.mp4");
				if (req.url === "/capture-region") {
					const outRel = parsed.out?.trim() || "work/canvas-handoff.png";
					if (!outRel.toLowerCase().endsWith(".png")) {
						throw new Error("capture-region out path must end with .png");
					}
					const outputPngPath = await assertSafeWorkspacePath(
						ctx.workspaceDir,
						outRel,
						["work/", "output/assets/"],
						{ mustExist: false },
					);
					await assertSafeWorkspacePath(
						ctx.workspaceDir,
						`${outRel}.capture.json`,
						["work/", "output/assets/"],
						{ mustExist: false },
					);
					const captured = await captureCanvasRegionToPng({
						workspaceDir: ctx.workspaceDir,
						sceneHtmlPath,
						baseCutPath,
						outputPngPath,
						width: ctx.width,
						height: ctx.height,
						durationSec: ctx.durationSec,
						sourceFps: ctx.fps,
						timeSec: Number(parsed.timeSec) || 0,
						zoneId: parsed.zoneId,
						crop: parsed.crop,
						excludeCursors: parsed.excludeCursors,
						excludeRulers: parsed.excludeRulers,
						excludeSpeaker: parsed.excludeSpeaker,
						targetUv: parsed.targetUv,
					});
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ ok: true, capture: captured }));
					return;
				}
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
					sourceFps: ctx.fps,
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
	const captureEndpoint = endpoint.replace(/\/snap$/, "/capture-region");
	const script = `#!/usr/bin/env node
// ZakiStudio Real-Time VFX Snapshot & Canvas Region Capture Helper (read-only)
// Usage:
//   node input/snap.mjs 0.5 3.2 8.0
//   node input/snap.mjs capture-region --time 4.0 --zone cmp --out work/handoff.png [--exclude-cursors true] [--exclude-rulers true] [--exclude-speaker true]
const argv = process.argv.slice(2);
if (argv[0] === "capture-region") {
	const flags = {};
	for (let i = 1; i < argv.length; i++) {
		if (argv[i].startsWith("--")) {
			flags[argv[i].slice(2)] = argv[i + 1] ?? "true";
			i++;
		}
	}
	const boolFlag = (k, def) => (flags[k] === undefined ? def : flags[k] !== "false" && flags[k] !== "0");
	let crop;
	if (flags.crop) {
		const nums = flags.crop.split(",").map(Number);
		if (nums.length === 4 && nums.every(Number.isFinite)) {
			crop = { x: nums[0], y: nums[1], width: nums[2], height: nums[3] };
		}
	}
	let targetUv;
	if (flags.uv) {
		const nums = flags.uv.split(",").map(Number);
		if (nums.length === 4 && nums.every(Number.isFinite)) {
			targetUv = { u0: nums[0], v0: nums[1], u1: nums[2], v1: nums[3] };
		}
	}
	const res = await fetch(${JSON.stringify(captureEndpoint)}, {
		method: "POST",
		headers: { "Content-Type": "application/json", "x-zaki-token": ${JSON.stringify(token)} },
		body: JSON.stringify({
			workspaceDir: ${JSON.stringify(workspaceDir)},
			timeSec: Number(flags.time ?? flags.t ?? 0),
			zoneId: flags.zone || undefined,
			crop,
			targetUv,
			out: flags.out || "work/canvas-handoff.png",
			excludeCursors: boolFlag("exclude-cursors", true),
			excludeRulers: boolFlag("exclude-rulers", true),
			excludeSpeaker: boolFlag("exclude-speaker", true),
		}),
	});
	const data = await res.json();
	if (!data.ok) {
		console.error("Canvas region capture failed:", data.error || res.statusText);
		process.exit(1);
	}
	console.log(JSON.stringify(data.capture));
	process.exit(0);
}
const times = argv.map(Number).filter((n) => Number.isFinite(n) && n >= 0);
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
