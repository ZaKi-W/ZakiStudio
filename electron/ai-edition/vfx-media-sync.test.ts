// @vitest-environment jsdom
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertSeekAndRenderResult,
	captureCanvasRegionToPng,
	exportVfxSceneToMp4,
	projectWorldBoundsToViewportCrop,
	VFX_SCENE_RUNTIME_JS,
} from "./vfx-scene-runtime";

const capturePageSpy = vi.fn();
const executeJsSpy = vi.fn();
const onBeforeRequestSpy = vi.fn();
const browserWindowCtorSpy = vi.fn();

vi.mock("electron", () => ({
	BrowserWindow: class MockBrowserWindow {
		destroyed = false;
		webContents = {
			session: {
				webRequest: {
					onBeforeRequest: onBeforeRequestSpy,
				},
			},
			executeJavaScript: executeJsSpy,
			capturePage: capturePageSpy,
		};
		constructor(opts: unknown) {
			browserWindowCtorSpy(opts);
		}
		setContentSize() {
			// noop mock
		}
		async loadURL() {
			// noop mock
		}
		isDestroyed() {
			return this.destroyed;
		}
		destroy() {
			this.destroyed = true;
		}
	},
}));

type SeekResult = {
	ok: boolean;
	errors: Array<{ label: string; reason: string; targetSec: number; actualSec: number }>;
	fastPathCount: number;
};

type RuntimeWin = {
	ZakiVFX: {
		attachVideo(v: HTMLVideoElement): void;
		registerMediaVideo(
			v: HTMLVideoElement,
			opts: { startSec: number; endSec?: number; loop?: boolean; sourceFps?: number },
		): { unregister(): void; isMaster?: boolean };
		getRegisteredMediaVideos(): Array<{ startSec: number; endSec: number; loop: boolean }>;
		createTransitionBridge(config: {
			canvas: HTMLElement | string;
			metalVideo: HTMLVideoElement | string;
			demoVideo?: HTMLElement | string;
			speaker?: HTMLElement | string;
			reuseBaseVideoForDemo?: boolean;
			crossfadeSec?: number;
			segments: {
				metalStartSec: number;
				metalEndSec: number;
				demoStartSec?: number;
				demoEndSec?: number;
				returnSec?: number;
			};
		}): {
			render(t: number): {
				canvasOpacity: number;
				metalOpacity: number;
				demoOpacity: number;
				speakerVisible: boolean;
				speakerMode: string;
			};
			destroy?: () => void;
		};
		onFrame(cb: (t: number) => void): void;
	};
	__zakiSeekAndRender(
		t: number,
		opts?: {
			timeoutMs?: number;
			signal?: AbortSignal;
			toleranceSec?: number;
			sourceFps?: number;
		},
	): Promise<SeekResult>;
	__zakiCheckMediaReady(t: number): string[];
};

function createMockVideo(opts: {
	id: string;
	duration?: number;
	readyState?: number;
	error?: MediaError | null;
	neverSeek?: boolean;
	driftOffset?: number;
	src?: string;
	rvfcMediaTimes?: Array<number | "never">;
}) {
	const v = document.createElement("video");
	v.id = opts.id;
	let cur = 0;
	let seeking = false;
	let paused = true;
	let rate = 1;
	let seekCount = 0;
	let rvfcCalls = 0;
	const pendingRvfc: Array<() => void> = [];

	Object.defineProperties(v, {
		currentSrc: { value: opts.src ?? `file:///tmp/${opts.id}.mp4`, configurable: true },
		readyState: { value: opts.readyState ?? 4, writable: true, configurable: true },
		duration: { value: opts.duration ?? 5, configurable: true },
		error: { value: opts.error ?? null, writable: true, configurable: true },
		paused: {
			get: () => paused,
			set: (val: boolean) => {
				paused = val;
			},
			configurable: true,
		},
		seeking: {
			get: () => seeking,
			set: (val: boolean) => {
				seeking = val;
			},
			configurable: true,
		},
		playbackRate: {
			get: () => rate,
			set: (val: number) => {
				rate = val;
			},
			configurable: true,
		},
		currentTime: {
			get: () => cur,
			set: (val: number) => {
				seekCount += 1;
				if (opts.neverSeek) {
					seeking = true;
					return;
				}
				cur = val + (opts.driftOffset ?? 0);
				seeking = false;
				queueMicrotask(() => {
					v.dispatchEvent(new Event("seeked"));
					while (pendingRvfc.length > 0) {
						pendingRvfc.shift()?.();
					}
				});
			},
			configurable: true,
		},
	});
	v.pause = vi.fn(() => {
		paused = true;
	});
	v.play = vi.fn(async () => {
		paused = false;
	});

	if (opts.rvfcMediaTimes) {
		const seq = [...opts.rvfcMediaTimes];
		(
			v as unknown as {
				requestVideoFrameCallback: (
					cb: (now: number, meta: { mediaTime: number }) => void,
				) => number;
				cancelVideoFrameCallback: (id: number) => void;
			}
		).requestVideoFrameCallback = (cb) => {
			rvfcCalls += 1;
			const nextVal = seq.length > 1 ? seq.shift() : seq[0];
			const id = rvfcCalls;
			if (nextVal !== "never" && typeof nextVal === "number") {
				pendingRvfc.push(() => cb(performance.now(), { mediaTime: nextVal }));
			}
			return id;
		};
		(
			v as unknown as {
				cancelVideoFrameCallback: (id: number) => void;
			}
		).cancelVideoFrameCallback = () => {
			pendingRvfc.length = 0;
		};
	}

	document.body.append(v);
	return Object.assign(v, {
		getSeekCount: () => seekCount,
		getRvfcCalls: () => rvfcCalls,
	});
}

function rt() {
	return window as unknown as RuntimeWin;
}

describe("P0-1/P0-2/P1-4: master video protection, rVFC frame verification, render errors & capture guards", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.history.replaceState(null, "", "/?mode=export&width=640&height=360&duration=10");
		document.body.innerHTML = "";
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			cb(0);
			return 1;
		});
		window.eval(VFX_SCENE_RUNTIME_JS);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.replaceChildren();
	});

	it("P0-1: never registers #base-video as auxiliary track or pauses/mutes it when bridge is created during document loading", () => {
		// Re-run runtime while document.readyState === "loading" (before DOMContentLoaded)
		window.history.replaceState(null, "", "/?mode=preview&width=640&height=360&duration=12");
		document.body.innerHTML =
			'<div id="world"></div><video id="base-video"></video><video id="metal"></video>';
		const base = document.getElementById("base-video") as HTMLVideoElement;
		const metal = document.getElementById("metal") as HTMLVideoElement;
		const basePause = vi.fn();
		base.pause = basePause;
		metal.pause = vi.fn();
		Object.defineProperty(base, "paused", { value: false, writable: true, configurable: true });
		Object.defineProperty(base, "muted", { value: false, writable: true, configurable: true });
		Object.defineProperty(base, "currentTime", { value: 0, writable: true, configurable: true });
		Object.defineProperty(document, "readyState", { value: "loading", configurable: true });

		let rafCb: FrameRequestCallback | null = null;
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			rafCb = cb;
			return 1;
		});

		try {
			window.eval(VFX_SCENE_RUNTIME_JS);
			const bridge = rt().ZakiVFX.createTransitionBridge({
				canvas: "#world",
				metalVideo: "#metal",
				speaker: "#base-video",
				demoVideo: "#base-video",
				segments: { metalStartSec: 4, metalEndSec: 7, demoStartSec: 7, demoEndSec: 10 },
			});

			// Fire DOMContentLoaded and one preview frame tick at t=0
			document.dispatchEvent(new Event("DOMContentLoaded"));
			(rafCb as FrameRequestCallback | null)?.(0);

			// Only Metal should be registered; master video must remain unmuted and unpaused.
			expect(rt().ZakiVFX.getRegisteredMediaVideos()).toHaveLength(1);
			expect(base.muted).toBe(false);
			expect(basePause).not.toHaveBeenCalled();

			// Also verify speaker-only bridge created before DOMContentLoaded shows demo at t=8 and restores PiP at t=10.5
			const speakerOnlyBridge = rt().ZakiVFX.createTransitionBridge({
				canvas: "#world",
				metalVideo: "#metal",
				speaker: "#base-video",
				segments: { metalStartSec: 4, metalEndSec: 7, demoStartSec: 7, demoEndSec: 10 },
			});
			const atDemo = speakerOnlyBridge.render(8.0);
			expect(atDemo.speakerMode).toBe("fullscreen-demo");
			expect(base.style.visibility).toBe("visible");
			expect(base.style.width).toBe("100%");
			const atReturn = speakerOnlyBridge.render(10.5);
			expect(atReturn.speakerMode).toBe("pip");
			expect(bridge.render(0).speakerMode).toBe("pip");
		} finally {
			Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
		}
	});

	it("P0-2: rejects 2-frame drift (1.966667s), forces real re-seek on retry (1.75s), rejects missing rVFC callback, and allows 30->60 repeat frame", async () => {
		// 1. Exact frame (2.000s) succeeds
		const vOk = createMockVideo({ id: "v-ok", duration: 5, rvfcMediaTimes: [2.0] });
		const hOk = rt().ZakiVFX.registerMediaVideo(vOk, { startSec: 0, endSec: 5, sourceFps: 60 });
		expect((await rt().__zakiSeekAndRender(2.0, { timeoutMs: 80 })).ok).toBe(true);
		hOk.unregister();

		// 2. 60fps 2-frame drift (1.966667s = 33.3ms error) MUST be rejected
		const v2Frame = createMockVideo({
			id: "v-2f",
			duration: 5,
			rvfcMediaTimes: [1.966667, 1.966667],
		});
		const h2f = rt().ZakiVFX.registerMediaVideo(v2Frame, { startSec: 0, endSec: 5, sourceFps: 60 });
		const res2f = await rt().__zakiSeekAndRender(2.0, { timeoutMs: 80 });
		expect(res2f.ok).toBe(false);
		expect(res2f.errors[0]).toMatchObject({ label: "#v-2f", reason: "drift" });
		expect(v2Frame.getSeekCount()).toBe(2);
		expect(v2Frame.getRvfcCalls()).toBe(2);
		h2f.unregister();

		// 3. Wrong frame (1.750s) triggers forced re-seek & fresh rVFC on retry; still fails if persistent
		const vWrong = createMockVideo({
			id: "v-wrong",
			duration: 5,
			rvfcMediaTimes: [1.75, 1.75],
		});
		const hWrong = rt().ZakiVFX.registerMediaVideo(vWrong, { startSec: 0, endSec: 5 });
		const resWrong = await rt().__zakiSeekAndRender(2.0, { timeoutMs: 80 });
		expect(resWrong.ok).toBe(false);
		expect(resWrong.errors[0]).toMatchObject({ label: "#v-wrong", reason: "drift" });
		expect(vWrong.getSeekCount()).toBe(2);
		expect(vWrong.getRvfcCalls()).toBe(2);
		hWrong.unregister();

		// 4. Missing rVFC callback never forges success via readyState/currentTime
		const vNoCb = createMockVideo({
			id: "v-nocb",
			duration: 5,
			rvfcMediaTimes: ["never", "never"],
		});
		const hNoCb = rt().ZakiVFX.registerMediaVideo(vNoCb, { startSec: 0, endSec: 5 });
		const resNoCb = await rt().__zakiSeekAndRender(2.0, { timeoutMs: 40 });
		expect(resNoCb.ok).toBe(false);
		expect(resNoCb.errors[0]).toMatchObject({
			label: "#v-nocb",
			reason: "frame_callback_timeout",
		});
		hNoCb.unregister();

		// 5. Legal 30fps base-cut repeat frame during 60fps export (16.67ms delta) is allowed
		const base30 = createMockVideo({ id: "base-video", duration: 10, rvfcMediaTimes: [1.983333] });
		rt().ZakiVFX.attachVideo(base30);
		expect((await rt().__zakiSeekAndRender(2.0, { timeoutMs: 80 })).ok).toBe(true);
	});

	it("P0-2: propagates onFrame render exceptions as ok=false and keeps boolean true backward compatibility", async () => {
		expect(() => assertSeekAndRenderResult(true, 1.0)).not.toThrow();
		rt().ZakiVFX.onFrame(() => {
			throw new Error("boom in onFrame");
		});
		const res = await rt().__zakiSeekAndRender(1.0);
		expect(res.ok).toBe(false);
		expect(res.errors[0].reason).toContain("boom in onFrame");
		expect(() => assertSeekAndRenderResult(res, 1.0)).toThrow(/boom in onFrame/);
	});

	it("handles parallel multi-track seeks, loop boundaries, backward seek, and same-frame fast path", async () => {
		const base = createMockVideo({ id: "base-video", duration: 10 });
		const aux1 = createMockVideo({ id: "metal-1", duration: 3 });
		const aux2 = createMockVideo({ id: "loop-2", duration: 2 });
		rt().ZakiVFX.attachVideo(base);
		rt().ZakiVFX.registerMediaVideo(aux1, { startSec: 2, endSec: 5, loop: false });
		rt().ZakiVFX.registerMediaVideo(aux2, { startSec: 1, endSec: 6, loop: true });

		const r1 = await rt().__zakiSeekAndRender(3.5);
		expect(r1.ok).toBe(true);
		expect(aux1.currentTime).toBeCloseTo(1.5, 3);
		expect(aux2.currentTime).toBeCloseTo(0.5, 3);

		const rFast = await rt().__zakiSeekAndRender(3.5);
		expect(rFast.ok).toBe(true);
		expect(rFast.fastPathCount).toBe(3);

		const rBack = await rt().__zakiSeekAndRender(2.0);
		expect(rBack.ok).toBe(true);
		expect(aux1.currentTime).toBeCloseTo(0, 3);

		const rEnd = await rt().__zakiSeekAndRender(5.0);
		expect(rEnd.ok).toBe(true);
		expect(aux1.currentTime).toBeCloseTo(2.999, 2);
	});

	it("P0-2/P1-4: blocks export when runtime hook is missing, aborts before capturePage, and rejects out-of-viewport / missing-zone region capture", async () => {
		// Off-screen zone projection returns null instead of clamping to a 2px sliver
		expect(
			projectWorldBoundsToViewportCrop(
				{ x: 1500, y: 0, w: 200, h: 100 },
				{ x: 400, y: 300, zoom: 1 },
				800,
				600,
			),
		).toBeNull();

		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zaki-export-fail-"));
		try {
			const sceneHtml = path.join(dir, "scene.html");
			const baseCut = path.join(dir, "base-cut.mp4");
			const dest = path.join(dir, "final.mp4");
			const oldPng = path.join(dir, "work", "handoff.png");
			await fs.mkdir(path.join(dir, "work"), { recursive: true });
			await fs.writeFile(sceneHtml, "<video id='base-video'></video>");
			await fs.writeFile(baseCut, "base");
			await fs.writeFile(dest, "original-final-content");
			await fs.writeFile(oldPng, "keep-old-png");
			const fakeFfmpeg = path.join(dir, "mock-ffmpeg.cjs");
			await fs.writeFile(
				fakeFfmpeg,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("-encoders")) {
	console.log(" V..... libx264\\n A..... aac");
	process.exit(0);
}
if (args.includes("-filters")) {
	console.log(" amix alimiter apad scale pad concat");
	process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
				"utf8",
			);
			await fs.chmod(fakeFfmpeg, 0o755);

			// Simulate missing __zakiSeekAndRender hook in export
			executeJsSpy.mockImplementation(async (script: string) => {
				if (script.includes("document.fonts")) return true;
				if (script.includes("__zakiCollectSfxEvents")) return [];
				if (script.includes("__zakiSeekAndRender")) {
					return {
						ok: false,
						errors: [
							{ label: "runtime", reason: "missing_seek_hook", targetSec: 0, actualSec: NaN },
						],
					};
				}
				return true;
			});

			await expect(
				exportVfxSceneToMp4({
					sceneHtmlPath: sceneHtml,
					baseCutPath: baseCut,
					destinationPath: dest,
					ffmpegPath: fakeFfmpeg,
					width: 640,
					height: 360,
					fps: 30,
					durationSec: 1,
					hasAudio: false,
				}),
			).rejects.toThrow(/missing_seek_hook/);

			expect(capturePageSpy).not.toHaveBeenCalled();
			expect(await fs.readFile(dest, "utf8")).toBe("original-final-content");
			expect(browserWindowCtorSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					webPreferences: expect.objectContaining({
						partition: expect.stringMatching(/^vfx-export-/),
					}),
				}),
			);
			expect(onBeforeRequestSpy).toHaveBeenLastCalledWith(null);

			// Missing zoneId in captureCanvasRegionToPng throws and preserves prior PNG
			executeJsSpy.mockImplementation(async (script: string) => {
				if (script.includes("__zakiSeekAndRender")) return { ok: true, errors: [] };
				if (script.includes("__zakiGetSwarmZoneGeometry")) return null;
				return true;
			});
			await expect(
				captureCanvasRegionToPng({
					workspaceDir: dir,
					sceneHtmlPath: sceneHtml,
					baseCutPath: baseCut,
					outputPngPath: oldPng,
					width: 800,
					height: 600,
					durationSec: 5,
					timeSec: 2,
					zoneId: "nonexistent-zone",
				}),
			).rejects.toThrow(/nonexistent-zone/);
			expect(await fs.readFile(oldPng, "utf8")).toBe("keep-old-png");

			// P1-4: Metadata rename failure rolls back PNG so old PNG + old META remain consistent
			const oldMeta = `${oldPng}.capture.json`;
			await fs.writeFile(oldMeta, "keep-old-meta", "utf8");
			executeJsSpy.mockResolvedValue({ ok: true, errors: [] });
			capturePageSpy.mockResolvedValue({ toPNG: () => Buffer.from("new-png-bytes") });
			const realRename = fs.rename.bind(fs);
			const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (String(to).endsWith(".capture.json")) {
					throw new Error("mock metadata rename failed");
				}
				return realRename(from, to);
			});
			try {
				await expect(
					captureCanvasRegionToPng({
						workspaceDir: dir,
						sceneHtmlPath: sceneHtml,
						baseCutPath: baseCut,
						outputPngPath: oldPng,
						width: 800,
						height: 600,
						durationSec: 5,
						timeSec: 1,
					}),
				).rejects.toThrow(/mock metadata rename failed/);
			} finally {
				renameSpy.mockRestore();
			}
			expect(await fs.readFile(oldPng, "utf8")).toBe("keep-old-png");
			expect(await fs.readFile(oldMeta, "utf8")).toBe("keep-old-meta");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("R3: keeps repeated failed seeks consistent, honors 25/29.97/30fps display intervals, and aligns direct vs prior bridge seeks", async () => {
		window.history.replaceState({}, "", "/?mode=export&width=800&height=600&duration=14");
		document.body.innerHTML = "";
		window.eval(VFX_SCENE_RUNTIME_JS);
		const rt = window as unknown as RuntimeWin;

		const makeStub = (offset: number | null) => {
			const v = document.createElement("video");
			let cur = 0;
			v.pause = () => undefined;
			Object.defineProperties(v, {
				duration: { value: 12 },
				readyState: { value: 4 },
				seeking: { value: false },
				currentTime: {
					get: () => cur,
					set: (x: number) => {
						cur = x;
						queueMicrotask(() => v.dispatchEvent(new Event("seeked")));
					},
				},
			});
			(
				v as unknown as {
					requestVideoFrameCallback: (
						cb: (now: number, meta: { mediaTime: number }) => void,
					) => number;
					cancelVideoFrameCallback: () => void;
				}
			).requestVideoFrameCallback = (cb) => {
				if (offset !== null) queueMicrotask(() => cb(0, { mediaTime: cur + offset }));
				return 1;
			};
			(v as unknown as { cancelVideoFrameCallback: () => void }).cancelVideoFrameCallback = () =>
				undefined;
			return v;
		};

		// Repeated failed seeks at the same timestamp must stay ok:false (never bypass rVFC)
		for (const offset of [0, -2 / 60, -0.25, null]) {
			const v = makeStub(offset);
			const reg = rt.ZakiVFX.registerMediaVideo(v, { startSec: 0, endSec: 10 });
			const r1 = await rt.__zakiSeekAndRender(2);
			const r2 = await rt.__zakiSeekAndRender(2);
			expect(r1.ok).toBe(offset === 0);
			expect(r2.ok).toBe(r1.ok);
			reg.unregister();
		}

		// 25 / 29.97 / 30fps master display interval covers 60fps sample timestamps
		for (const fps of [25, 30000 / 1001, 30]) {
			const t = fps === 30 ? 1 / 60 : 2 / 60;
			const pts = Math.floor(t * fps) / fps;
			const base = makeStub(pts - t);
			base.id = "base-video";
			document.body.append(base);
			const res = await rt.__zakiSeekAndRender(t, { sourceFps: fps });
			expect(res.ok).toBe(true);
			base.remove();
		}

		// Direct seek vs prior seek at crossfade tail (7.1s) and return hold (10.1s) yield identical visible frames
		const sampleAt = async (times: number[]) => {
			window.eval(VFX_SCENE_RUNTIME_JS);
			const localRt = window as unknown as RuntimeWin;
			const m = makeStub(0);
			const d = makeStub(0);
			const canvas = document.createElement("div");
			const bridge = localRt.ZakiVFX.createTransitionBridge({
				canvas,
				metalVideo: m,
				demoVideo: d,
				crossfadeSec: 0.18,
				segments: {
					metalStartSec: 4,
					metalEndSec: 7,
					demoStartSec: 7,
					demoEndSec: 10,
					returnSec: 11,
				},
			});
			for (const t of times) {
				const res = await localRt.__zakiSeekAndRender(t);
				expect(res.ok).toBe(true);
				bridge.render(t);
			}
			bridge.destroy?.();
			return [m, d].map((el) => [
				el.style.opacity,
				Number(el.style.opacity) > 0.001 ? el.currentTime : null,
			]);
		};
		for (const t of [7.1, 10.1]) {
			expect(await sampleAt([t])).toEqual(await sampleAt([t - 0.15, t]));
		}
	});

	it("R3: cancelling export on the final frame progress callback preserves existing MP4 and never reports 100%", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vfx-cancel-last-frame-"));
		try {
			const outputDir = path.join(dir, "output");
			const inputDir = path.join(dir, "input");
			await fs.mkdir(outputDir, { recursive: true });
			await fs.mkdir(inputDir, { recursive: true });
			const sceneHtml = path.join(outputDir, "scene.html");
			const baseCut = path.join(inputDir, "base-cut.mp4");
			const dest = path.join(dir, "final.mp4");
			const fakeFfmpeg = path.join(dir, "mock-ffmpeg.cjs");
			await fs.writeFile(sceneHtml, "<video id='base-video'></video>", "utf8");
			await fs.writeFile(baseCut, "base", "utf8");
			await fs.writeFile(dest, "original-keep-mp4", "utf8");
			await fs.writeFile(
				fakeFfmpeg,
				`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("-encoders")) {
	console.log(" V..... libx264\\n A..... aac");
	process.exit(0);
}
if (args.includes("-filters")) {
	console.log(" amix alimiter apad scale pad concat");
	process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
	fs.writeFileSync(args[args.length - 1], "new-mp4");
	process.exit(0);
});
`,
				"utf8",
			);
			await fs.chmod(fakeFfmpeg, 0o755);

			executeJsSpy.mockImplementation(async (script: string) => {
				if (script.includes("__zakiCollectSfxEvents")) return [];
				return { ok: true, errors: [] };
			});
			capturePageSpy.mockResolvedValue({ toPNG: () => Buffer.from("png") });

			const ctrl = new AbortController();
			let reported100 = false;
			await expect(
				exportVfxSceneToMp4({
					sceneHtmlPath: sceneHtml,
					baseCutPath: baseCut,
					destinationPath: dest,
					ffmpegPath: fakeFfmpeg,
					width: 320,
					height: 240,
					fps: 30,
					durationSec: 0.1,
					hasAudio: false,
					signal: ctrl.signal,
					onProgress: ({ frame, totalFrames, percent }) => {
						if (frame === totalFrames && percent === 99) ctrl.abort();
						if (percent === 100) reported100 = true;
					},
				}),
			).rejects.toThrow(/取消/);

			expect(ctrl.signal.aborted).toBe(true);
			expect(reported100).toBe(false);
			expect(await fs.readFile(dest, "utf8")).toBe("original-keep-mp4");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("R4: enforces exact CFR frame boundaries, accepts 30/60fps tail holds, preserves backup on double rename failure, and validates audioMix before WAV", async () => {
		const makeCfr = (fps: number, shift = 0, duration = 12) => {
			const v = document.createElement("video");
			let cur = 0;
			v.pause = () => undefined;
			Object.defineProperties(v, {
				duration: { value: duration },
				readyState: { value: 4 },
				seeking: { value: false },
				currentTime: {
					get: () => cur,
					set: (x: number) => {
						cur = x;
						queueMicrotask(() => v.dispatchEvent(new Event("seeked")));
					},
				},
			});
			(
				v as unknown as {
					requestVideoFrameCallback: (
						cb: (now: number, meta: { mediaTime: number }) => void,
					) => number;
					cancelVideoFrameCallback: () => void;
				}
			).requestVideoFrameCallback = (cb) => {
				queueMicrotask(() => {
					const pts = Math.max(0, Math.floor(cur * fps + 1e-8) + shift) / fps;
					cb(0, { mediaTime: pts });
				});
				return 1;
			};
			(v as unknown as { cancelVideoFrameCallback: () => void }).cancelVideoFrameCallback = () =>
				undefined;
			return v;
		};

		// Exact frame-index boundary checks: reject 1-frame-late at exact frame start (t=2.0s)
		for (const [fps, t, shift] of [
			[25, 0.033333, 0],
			[30, 2, -1],
			[60, 2, -1],
			[60, 2, -2],
			[30, 2, 0],
		] as const) {
			window.history.replaceState(
				{},
				"",
				`/?mode=export&width=800&height=600&duration=14&sourceFps=${fps}`,
			);
			document.body.innerHTML = "";
			window.eval(VFX_SCENE_RUNTIME_JS);
			const rt = window as unknown as RuntimeWin;
			const base = makeCfr(fps, shift);
			base.id = "base-video";
			document.body.append(base);
			const res = await rt.__zakiSeekAndRender(t);
			expect(res.ok).toBe(shift === 0);
		}

		// 30fps and 60fps finite 3s auxiliary clips holding their final frame at 7.1s / 10.1s
		for (const [fps, t] of [
			[30, 7.1],
			[30, 10.1],
			[60, 7.1],
			[60, 10.1],
		] as const) {
			window.history.replaceState(
				{},
				"",
				"/?mode=export&width=800&height=600&duration=14&sourceFps=30",
			);
			document.body.innerHTML = '<div id="world"></div>';
			window.eval(VFX_SCENE_RUNTIME_JS);
			const rt = window as unknown as RuntimeWin;
			const m = makeCfr(fps, 0, 3);
			const d = makeCfr(fps, 0, 3);
			m.id = "metal";
			d.id = "demo";
			const bridge = rt.ZakiVFX.createTransitionBridge({
				canvas: "#world",
				metalVideo: m,
				demoVideo: d,
				crossfadeSec: 0.18,
				segments: {
					metalStartSec: 4,
					metalEndSec: 7,
					demoStartSec: 7,
					demoEndSec: 10,
					returnSec: 11,
				},
			});
			rt.ZakiVFX.onFrame((x) => bridge.render(x));
			const res = await rt.__zakiSeekAndRender(t);
			expect(res.ok).toBe(true);
			bridge.destroy?.();
		}

		// Double rename failure (meta rename + backup restore rename) preserves old PNG backup
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vfx-r4-double-fail-"));
		try {
			await fs.mkdir(path.join(dir, "output"), { recursive: true });
			await fs.mkdir(path.join(dir, "input"), { recursive: true });
			await fs.mkdir(path.join(dir, "work"), { recursive: true });
			const sceneHtml = path.join(dir, "output", "scene.html");
			const baseCut = path.join(dir, "input", "base-cut.mp4");
			const outPng = path.join(dir, "work", "card.png");
			await fs.writeFile(sceneHtml, "<video id='base-video'></video>", "utf8");
			await fs.writeFile(baseCut, "base", "utf8");
			await fs.writeFile(outPng, "old PNG", "utf8");
			await fs.writeFile(`${outPng}.capture.json`, "old meta", "utf8");

			executeJsSpy.mockResolvedValue({ ok: true, errors: [] });
			capturePageSpy.mockResolvedValue({ toPNG: () => Buffer.from("new PNG") });
			const realRename = fs.rename.bind(fs);
			const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (String(to).endsWith(".capture.json")) throw new Error("meta failed");
				if (String(from).includes(".bak.")) throw new Error("restore failed");
				return realRename(from, to);
			});
			try {
				await expect(
					captureCanvasRegionToPng({
						workspaceDir: dir,
						sceneHtmlPath: sceneHtml,
						baseCutPath: baseCut,
						outputPngPath: outPng,
						width: 800,
						height: 600,
						durationSec: 12,
						sourceFps: 25,
						timeSec: 0.04,
					}),
				).rejects.toThrow(/original image preserved at .*\.bak\./);
			} finally {
				renameSpy.mockRestore();
			}
			const workFiles = await fs.readdir(path.join(dir, "work"));
			const pngContents = await Promise.all(
				workFiles
					.filter((f) => f.endsWith(".png"))
					.map((f) => fs.readFile(path.join(dir, "work", f), "utf8")),
			);
			expect(pngContents).toContain("old PNG");

			// Dual-track mix without amix/alimiter/apad fails explicitly before WAV synthesis
			const noMixFfmpeg = path.join(dir, "no-mix-ffmpeg.cjs");
			await fs.writeFile(
				noMixFfmpeg,
				`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("-encoders")) {
	console.log(" V..... libx264\\n A..... aac");
	process.exit(0);
}
if (args.includes("-filters")) {
	console.log(" scale pad concat");
	process.exit(0);
}
process.exit(0);
`,
				"utf8",
			);
			await fs.chmod(noMixFfmpeg, 0o755);
			executeJsSpy.mockImplementation(async (script: string) => {
				if (script.includes("__zakiCollectSfxEvents")) {
					return [{ timeSec: 0.1, kind: "keyClick", pan: 0, pitchHz: 440, volume: 0.2 }];
				}
				return true;
			});
			await expect(
				exportVfxSceneToMp4({
					sceneHtmlPath: sceneHtml,
					baseCutPath: baseCut,
					destinationPath: path.join(dir, "out.mp4"),
					ffmpegPath: noMixFfmpeg,
					width: 320,
					height: 240,
					fps: 30,
					durationSec: 1,
					hasAudio: true,
				}),
			).rejects.toThrow(/amix|Audio mix/i);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
