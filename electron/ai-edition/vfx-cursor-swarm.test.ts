// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectWorldBoundsToViewportCrop, VFX_SCENE_RUNTIME_JS } from "./vfx-scene-runtime";

vi.mock("electron", () => ({ BrowserWindow: class {} }));

type Stage = {
	addZone(config: {
		target: string;
		id: string;
		start: number;
		duration: number;
		agents?: number;
		speaker?: "demo";
		beats?: Array<{ targetId?: string; peakSec: number }>;
	}): Stage;
	addCameraKeyframe(
		at: number,
		view: { x: number; y: number; zoom: number; transitionSec?: number },
	): Stage;
	getAudioEvents(): { timeSec: number; kind: string; pitchHz: number }[];
	getDiagnostics(storyboard?: unknown): {
		code: string;
		severity: string;
		zoneId?: string;
		elementId?: string;
	}[];
	applyStoryboard(storyboard: unknown): Stage;
	getZoneBounds(id: string): { x: number; y: number; w: number; h: number } | null;
	getCameraAt(t: number): { x: number; y: number; zoom: number };
	setCaptureMode(
		flags: {
			excludeCursors?: boolean;
			excludeRulers?: boolean;
			excludeSpeaker?: boolean;
		} | null,
	): void;
	ready: Promise<void>;
	render(t: number): void;
};
type Runtime = {
	ZakiVFX: {
		cursorSwarm: {
			createStage(options: {
				viewport: string;
				canvas: string;
				showRulers?: boolean;
				speaker?: HTMLVideoElement;
				sound?: boolean;
			}): Stage;
		};
		registerMediaVideo(
			video: HTMLVideoElement | string,
			options: { startSec: number; endSec?: number; loop?: boolean },
		): { unregister(): void };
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
			evalState(t: number): {
				canvasOpacity: number;
				metalOpacity: number;
				demoOpacity: number;
				speakerVisible: boolean;
				speakerMode: string;
			};
			render(t: number): {
				canvasOpacity: number;
				metalOpacity: number;
				demoOpacity: number;
				speakerVisible: boolean;
				speakerMode: string;
			};
		};
		createFallback3DStage(options: {
			container: HTMLElement | string;
			carrier?: string;
			rig?: string;
			material?: string;
			textureUrl?: string;
			startSec?: number;
			endSec?: number;
			bg?: string;
			accent?: string;
		}): {
			element: HTMLElement;
			render(t: number): { active: boolean; progress: number; rotateY: number; scale: number };
		};
		getRegisteredMediaVideos(): Array<{ startSec: number; endSec: number; loop: boolean }>;
		onFrame(cb: (t: number) => void): void;
	};
	__zakiSeekAndRender(t: number): Promise<{ ok: boolean; errors: unknown[] }>;
	__zakiCollectSwarmDiagnostics(storyboard?: unknown): Promise<{ code: string }[]>;
	__zakiGetSwarmZoneGeometry(
		zoneId: string,
		t: number,
	): {
		bounds: { x: number; y: number; w: number; h: number };
		camera: { x: number; y: number; zoom: number };
	} | null;
	__zakiCheckMediaReady(t: number): string[];
};
const labels: string[] = [];
const draws: unknown[][] = [];
const byId = (id: string) => document.getElementById(id) as HTMLElement;
function box(id: string, x: number, y: number, w: number, h: number) {
	vi.spyOn(byId(id), "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, w, h));
}
function runtime() {
	return window as unknown as Runtime;
}
function create() {
	return runtime().ZakiVFX.cursorSwarm.createStage({
		viewport: "#viewport",
		canvas: "#world",
		showRulers: false,
	});
}
function init() {
	const stage = create().addZone({ target: "#zone", id: "zone", start: 0, duration: 5, agents: 5 });
	runtime().ZakiVFX.onFrame(stage.render);
	return stage;
}
beforeEach(() => {
	window.history.replaceState(null, "", "/?mode=export&width=800&height=600");
	document.body.innerHTML = `<div id="viewport"><div id="world"><section id="zone">
 <div id="first" style="background:red"></div><div id="copy" style="background:red"></div>
 <p id="title" data-peak="4" style="font-size:48px;opacity:0.8">你好👋世界</p>
 <hr id="line"><canvas id="media"></canvas><i data-swarm="skip" id="skip">x</i>
 </section></div></div>`;
	Object.defineProperties(byId("viewport"), {
		clientWidth: { value: 800 },
		clientHeight: { value: 600 },
	});
	box("world", 0, 0, 800, 600);
	box("zone", 0, 0, 600, 400);
	box("first", 20, 20, 100, 80);
	box("copy", 144, 20, 100, 80);
	box("title", 20, 150, 240, 64);
	box("line", 20, 240, 100, 1);
	box("media", 20, 280, 60, 60);
	const context = new Proxy(
		{ measureText: () => ({ width: 28 }), fillText: (s: string) => labels.push(s) },
		{
			get(target, key) {
				return Reflect.get(target, key) ?? ((...args: unknown[]) => draws.push([key, ...args]));
			},
		},
	);
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
		context as unknown as CanvasRenderingContext2D,
	);
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => cb(0));
	window.eval(VFX_SCENE_RUNTIME_JS);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
	labels.length = 0;
	draws.length = 0;
});
it("replays identical paint calls and DOM across backward and random seeks", async () => {
	init();
	async function sample(t: number) {
		draws.length = 0;
		labels.length = 0;
		await runtime().__zakiSeekAndRender(t);
		return { html: byId("world").outerHTML, labels: [...labels], draws: [...draws] };
	}
	await sample(0);
	const a = await sample(1.55);
	expect(a.labels.some((label) => label.includes("×"))).toBe(true);
	expect(byId("media").style.clipPath).toContain("inset");
	await sample(5);
	await sample(3.4);
	await sample(0.2);
	expect(await sample(1.55)).toEqual(a);
	expect(byId("skip").style.opacity).toBe("");
});
it("defers a detected sibling copy, shows spacing and restores original text styling at peak", async () => {
	const stage = init();
	await stage.ready;
	stage.render(0.4);
	expect(byId("copy").style.opacity).toBe("0");
	stage.render(4.17);
	expect(labels.some((s) => s.startsWith("⌥"))).toBe(true);
	expect(labels).toContain("24px");
	stage.render(3);
	expect(byId("title").style.clipPath).toContain("polygon");
	stage.render(4);
	expect(byId("title").style.opacity).toBe("0.8");
	expect(byId("title").style.clipPath).toBe("");
	expect(byId("title").style.scale).toBe("");
});
it("centers explicit camera keys and reverses a transition", async () => {
	const stage = init().addCameraKeyframe(5, { x: 400, y: 300, zoom: 2, transitionSec: 1 });
	await stage.ready;
	const transform = (t: number) => {
		stage.render(t);
		return byId("world").style.transform;
	};
	const mid = transform(4.5);
	expect(mid).toContain("scale(1.5)");
	expect(transform(5)).toContain("scale(2)");
	expect(transform(0)).toContain("scale(1)");
	expect(transform(4.5)).toBe(mid);
});
it("rejects invalid zones and nested registration", async () => {
	const stage = create();
	const zone = { target: "#zone", id: "zone", start: 0, duration: 5 };
	expect(() => stage.addZone({ ...zone, duration: 0 })).toThrow();
	stage.addZone(zone);
	expect(() => stage.addZone({ ...zone, id: "inner", target: "#first" })).toThrow();
	await stage.ready;
	expect(() => stage.addZone(zone)).toThrow();
});

it("avoids foreground content and restores the speaker after a full-screen demo seek", async () => {
	const speaker = document.createElement("video");
	byId("viewport").append(speaker);
	const demo = document.createElement("section");
	demo.id = "demo";
	byId("world").append(demo);
	box("demo", 800, 0, 800, 600);
	box("zone", 0, 0, 800, 600);
	box("title", 620, 50, 140, 80);
	const stage = runtime()
		.ZakiVFX.cursorSwarm.createStage({ viewport: "#viewport", canvas: "#world", speaker })
		.addZone({ target: "#zone", id: "a", start: 0, duration: 4 })
		.addZone({ target: "#demo", id: "b", start: 4, duration: 2, speaker: "demo" });
	await stage.ready;
	stage.render(1);
	const original = speaker.style.cssText;
	expect(speaker.style.width).toBe("136px");
	expect(Number.parseFloat(speaker.style.top)).toBeGreaterThan(300);
	stage.render(5);
	expect(speaker.style.width).toBe("800px");
	stage.render(1);
	expect(speaker.style.cssText).toBe(original);
});

it("collects deterministic events without playing sound on seek", async () => {
	const stage = init();
	await stage.ready;
	const collect = () =>
		(
			window as unknown as {
				__zakiCollectSfxEvents(): Promise<{ kind: string; timeSec: number }[]>;
			}
		).__zakiCollectSfxEvents();
	const first = await collect();
	expect(first.map((e) => e.kind)).toEqual(
		expect.arrayContaining(["guideSnap", "keyClick", "glassNote", "chordResolve"]),
	);
	stage.render(5);
	stage.render(0);
	stage.render(3.5);
	expect(await collect()).toEqual(first);
});

it("disables the entire event track when requested", async () => {
	const stage = runtime()
		.ZakiVFX.cursorSwarm.createStage({ viewport: "#viewport", canvas: "#world", sound: false })
		.addZone({ id: "z", target: "#zone", start: 0, duration: 5 });
	await stage.ready;
	expect(stage.getAudioEvents()).toEqual([]);
});

it("only plays events crossed in forward preview, respecting seek and mute", async () => {
	const api = runtime().ZakiVFX as Runtime["ZakiVFX"] & {
		mode: string;
		getVideo: () => Partial<HTMLVideoElement>;
		sfx: { playSwarm: () => void };
	};
	const video = { paused: false, seeking: false, muted: false, volume: 1 };
	api.getVideo = () => video;
	api.mode = "preview";
	const play = vi.fn();
	api.sfx.playSwarm = play;
	const stage = init();
	await stage.ready;
	const time = stage.getAudioEvents().find((e) => e.kind === "glassNote")?.timeSec ?? 0;
	expect(time).toBeGreaterThan(0.3);
	stage.render(time - 0.01);
	stage.render(time);
	stage.render(time);
	expect(play).toHaveBeenCalledTimes(1);
	video.seeking = true;
	stage.render(time - 0.01);
	video.seeking = false;
	stage.render(time);
	video.muted = true;
	stage.render(time - 0.01);
	stage.render(time);
	expect(play).toHaveBeenCalledTimes(1);
	video.muted = false;
	stage.render(time - 0.01);
	stage.render(time);
	expect(play).toHaveBeenCalledTimes(2);
});

it("A1: shares one canvas zone across 3h -> 5min comparison beats and matches random seek", async () => {
	document.body.innerHTML = `<div id="viewport"><div id="world"><section id="compare">
		<div id="before" data-swarm="master" data-master-id="m1" style="background:#eee">
			<span id="before-num" data-swarm="text" data-peak="2.0">3h</span>
		</div>
		<div id="after" data-swarm="duplicate" data-master="m1" data-peak="4.2" style="background:#dff">
			<span id="after-num">5min</span>
		</div>
	</section></div></div>`;
	Object.defineProperties(byId("viewport"), {
		clientWidth: { value: 800 },
		clientHeight: { value: 600 },
	});
	box("world", 0, 0, 800, 600);
	box("compare", 0, 0, 760, 420);
	box("before", 40, 80, 260, 160);
	box("before-num", 70, 130, 120, 48);
	box("after", 360, 80, 260, 160);
	box("after-num", 390, 130, 140, 48);

	const stage = create().addZone({
		id: "cmp",
		target: "#compare",
		start: 0,
		duration: 6,
		agents: 4,
	});
	runtime().ZakiVFX.onFrame(stage.render);
	await stage.ready;

	// At t=2.0s (first beat peak), 3h is fully readable while 5min copy has not finished.
	await runtime().__zakiSeekAndRender(2.0);
	expect(byId("before-num").style.opacity).toBe("");
	expect(byId("after").style.opacity).toBe("0");

	// At t=4.2s (second beat peak), both 3h and 5min are fully readable for comparison.
	await runtime().__zakiSeekAndRender(4.2);
	const peakSnapshot = byId("world").outerHTML;
	expect(byId("before-num").style.opacity).toBe("");
	expect(byId("after").style.opacity).toBe("");

	// Random seeks back and forth reproduce the exact same DOM state.
	await runtime().__zakiSeekAndRender(0.5);
	await runtime().__zakiSeekAndRender(5.8);
	await runtime().__zakiSeekAndRender(4.2);
	expect(byId("world").outerHTML).toBe(peakSnapshot);
});

it("A1/A2: reports timing/dependency diagnostics, draws bezier lines, and handles start=0 guides", async () => {
	document.body.innerHTML = `<div id="viewport"><div id="world">
		<section id="z1">
			<div id="a1" style="background:#fff"></div>
			<div id="a2" data-peak="9" style="background:#fff"></div>
			<div id="curve" data-swarm="line" data-curve="cubic"></div>
			<p id="rich" data-swarm="text">中文 <span>富文本</span> 🚀</p>
		</section>
		<section id="z2"><div id="b1" style="background:#fff"></div></section>
	</div></div>`;
	Object.defineProperties(byId("viewport"), {
		clientWidth: { value: 800 },
		clientHeight: { value: 600 },
	});
	box("world", 0, 0, 800, 600);
	box("z1", 0, 0, 700, 500);
	box("a1", 40, 20, 120, 60);
	box("a2", 40, 100, 140, 60);
	box("curve", 40, 180, 160, 120);
	box("rich", 40, 320, 260, 40);
	box("z2", 800, 0, 700, 500);
	box("b1", 840, 40, 120, 60);

	const stage = create()
		.addZone({ id: "z1", target: "#z1", start: 0, duration: 4, agents: 4 })
		.addZone({ id: "z2", target: "#z2", start: 3, duration: 3, agents: 2 });
	await stage.ready;

	const diags = await runtime().__zakiCollectSwarmDiagnostics();
	expect(diags.some((d) => d.code === "zone_overlap")).toBe(true);
	expect(diags.some((d) => d.code === "peak_out_of_range")).toBe(true);

	// Space character emits lower-pitched keyClick (135 Hz) and start=0 guideSnap is at non-negative time
	const events = stage.getAudioEvents();
	expect(events.some((e) => e.kind === "keyClick" && e.pitchHz === 135)).toBe(true);
	expect(events.some((e) => e.kind === "guideSnap" && e.timeSec > 0)).toBe(true);

	// Capture mode can hide cursors/rulers cleanly (used by Phase D)
	stage.setCaptureMode({ excludeCursors: true, excludeRulers: true });
	draws.length = 0;
	labels.length = 0;
	stage.render(1.5);
	expect(labels.some((l) => ["Ada", "Linus", "Grace", "Alan"].includes(l))).toBe(false);
	stage.setCaptureMode(null);
});

it("B: registers auxiliary media videos and checks readiness during export seek", async () => {
	const aux = document.createElement("video");
	let cur = 0;
	Object.defineProperties(aux, {
		readyState: { value: 4, configurable: true },
		duration: { value: 3, configurable: true },
		paused: { value: true, writable: true, configurable: true },
		seeking: { value: false, writable: true, configurable: true },
		currentTime: {
			get: () => cur,
			set: (v: number) => {
				cur = v;
				queueMicrotask(() => aux.dispatchEvent(new Event("seeked")));
			},
			configurable: true,
		},
	});
	aux.pause = vi.fn();
	document.body.append(aux);
	const handle = runtime().ZakiVFX.registerMediaVideo(aux, { startSec: 2, endSec: 5, loop: false });
	await runtime().__zakiSeekAndRender(3.5);
	expect(aux.currentTime).toBeCloseTo(1.5, 2);
	expect(runtime().__zakiCheckMediaReady(3.5)).toEqual([]);
	handle.unregister();
});

it("D: bridges canvas -> 3D carrier -> demo -> return without black flash, double speaker, or duplicate audio", () => {
	const metalVideo = document.createElement("video");
	metalVideo.id = "metal-clip";
	metalVideo.pause = vi.fn();
	const speaker = document.createElement("video");
	speaker.id = "speaker-pip";
	document.body.append(metalVideo, speaker);

	const bridge = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo,
		speaker,
		crossfadeSec: 0.2,
		segments: {
			metalStartSec: 4.0,
			metalEndSec: 7.0,
			demoStartSec: 7.0,
			demoEndSec: 10.0,
			returnSec: 10.0,
		},
	});

	// Metal video is muted and auto-registered to avoid duplicate audio tracks
	expect(metalVideo.muted).toBe(true);
	expect(runtime().ZakiVFX.getRegisteredMediaVideos()).toEqual([
		{ startSec: 4, endSec: 7, loop: false },
	]);

	// Sample across every transition boundary: total opacity never dips (no black flash)
	for (const t of [0, 3.9, 4.0, 4.1, 5.5, 6.9, 7.0, 8.5, 9.9, 10.0, 10.5]) {
		const st = bridge.render(t);
		expect(st.canvasOpacity + st.metalOpacity + st.demoOpacity).toBeGreaterThanOrEqual(0.99);
	}

	// During 3D hero and demo push-in, speaker PiP is hidden (no double speaker)
	expect(bridge.render(5.5).speakerVisible).toBe(false);
	expect(speaker.style.visibility).toBe("hidden");
	expect(bridge.render(8.0).speakerVisible).toBe(false);

	// Returning to canvas restores both canvas and speaker PiP
	const back = bridge.render(10.5);
	expect(back.canvasOpacity).toBe(1);
	expect(back.speakerVisible).toBe(true);
	expect(speaker.style.visibility).toBe("");
});

it("04/05: applies demoOpacity to demo layer, switches reused base-video fullscreen, projects world crop, and renders fallback 3D", async () => {
	// 1. Separate demoVideo receives real demoOpacity & visibility (catches missing demoOpacity bug)
	const metalVideo = document.createElement("video");
	metalVideo.pause = vi.fn();
	const demoVideo = document.createElement("video");
	demoVideo.pause = vi.fn();
	const speaker = document.createElement("video");
	speaker.style.left = "620px";
	speaker.style.top = "40px";
	speaker.style.width = "140px";
	speaker.style.height = "80px";
	document.body.append(metalVideo, demoVideo, speaker);

	const bridge = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo,
		demoVideo,
		speaker,
		crossfadeSec: 0.2,
		segments: {
			metalStartSec: 3.0,
			metalEndSec: 5.0,
			demoStartSec: 5.0,
			demoEndSec: 8.0,
			returnSec: 8.0,
		},
	});
	bridge.render(1.0);
	expect(demoVideo.style.opacity).toBe("0");
	expect(demoVideo.style.visibility).toBe("hidden");
	bridge.render(6.0);
	expect(demoVideo.style.opacity).toBe("1");
	expect(demoVideo.style.visibility).toBe("visible");
	expect(demoVideo.muted).toBe(true);
	bridge.render(8.5);
	expect(demoVideo.style.opacity).toBe("0");
	expect(byId("world").style.opacity).toBe("1");

	// 2. Reused base-video demo switches speaker to fullscreen during demo and restores PiP on return
	const reusedBridge = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo,
		speaker,
		reuseBaseVideoForDemo: true,
		crossfadeSec: 0.2,
		segments: {
			metalStartSec: 2.0,
			metalEndSec: 4.0,
			demoStartSec: 4.0,
			demoEndSec: 6.0,
			returnSec: 6.0,
		},
	});
	reusedBridge.render(3.0);
	expect(speaker.style.visibility).toBe("hidden");
	reusedBridge.render(5.0);
	expect(speaker.style.visibility).toBe("visible");
	expect(speaker.style.width).toBe("100%");
	expect(speaker.style.height).toBe("100%");
	reusedBridge.render(6.5);
	expect(speaker.style.width).toBe("140px");
	expect(speaker.style.left).toBe("620px");

	// 3. World-space bounds project cleanly to viewport crop coordinates
	const stage = init();
	await stage.ready;
	const geom = runtime().__zakiGetSwarmZoneGeometry("zone", 2.0);
	expect(geom).not.toBeNull();
	const crop = projectWorldBoundsToViewportCrop(geom!.bounds, geom!.camera, 800, 600);
	expect(crop).not.toBeNull();
	expect(crop!.width).toBeGreaterThan(100);
	expect(crop!.height).toBeGreaterThan(100);
	expect(crop!.x).toBeGreaterThanOrEqual(0);
	expect(crop!.y).toBeGreaterThanOrEqual(0);

	// 4. Local callable CSS 3D fallback preserves texture URL and duration deterministically
	const fallbackHost = document.createElement("div");
	document.body.append(fallbackHost);
	const fallback = runtime().ZakiVFX.createFallback3DStage({
		container: fallbackHost,
		carrier: "glass-card",
		rig: "flip-reveal",
		textureUrl: "./assets/sources/card.png",
		startSec: 2,
		endSec: 5,
	});
	expect(fallbackHost.querySelector("img")?.getAttribute("src")).toBe("./assets/sources/card.png");
	expect(fallback.render(1.0).active).toBe(false);
	expect(fallback.element.style.visibility).toBe("hidden");
	const mid = fallback.render(3.5);
	expect(mid.active).toBe(true);
	expect(fallback.element.style.visibility).toBe("visible");
});

it("09: applies storyboard zoneId/targetId/peakSec bindings and diagnoses missing/drifted mappings", async () => {
	const stage = create().addZone({ target: "#zone", id: "zone", start: 0, duration: 5, agents: 5 });
	stage.applyStoryboard({
		beats: [{ startSec: 0, peakSec: 2.5, endSec: 5, zoneId: "zone", targetId: "first" }],
	});
	await stage.ready;

	// After applyStoryboard, #first finishes on time at peakSec=2.5s
	stage.render(2.5);
	expect(byId("first").style.opacity).toBe("");

	// Diagnostics detect missing zone, missing target, and retime drift on #title (data-peak=4 vs beat peakSec=2.2)
	const diags = await runtime().__zakiCollectSwarmDiagnostics({
		beats: [
			{ startSec: 0, peakSec: 2.5, endSec: 3, zoneId: "zone", targetId: "first" },
			{ startSec: 3, peakSec: 2.2, endSec: 5, zoneId: "zone", targetId: "title" },
			{ startSec: 0, peakSec: 1.5, endSec: 2, zoneId: "ghost-zone", targetId: "missing-el" },
		],
	});
	const codes = diags.map((d) => d.code);
	expect(codes).toContain("storyboard_peak_drift");
	expect(codes).toContain("storyboard_zone_missing");
	expect(codes).toContain("storyboard_target_missing");
});

it("P0-3: keeps canvas strictly 0 across short overlap (6.95..7.0), honors returnSec=11, and hides CursorSwarm overlay + speaker border", async () => {
	const speaker = document.createElement("video");
	speaker.id = "base-video";
	byId("viewport").append(speaker);
	const metalVideo = document.createElement("video");
	metalVideo.id = "metal-short";
	metalVideo.pause = vi.fn();
	byId("viewport").append(metalVideo);

	const stage = runtime()
		.ZakiVFX.cursorSwarm.createStage({ viewport: "#viewport", canvas: "#world", speaker })
		.addZone({ id: "z", target: "#zone", start: 0, duration: 12, agents: 4 });
	await stage.ready;

	const bridge = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo,
		speaker,
		reuseBaseVideoForDemo: true,
		crossfadeSec: 0.18,
		segments: {
			metalStartSec: 4,
			metalEndSec: 7,
			demoStartSec: 6.95,
			demoEndSec: 10,
			returnSec: 11,
		},
	});

	const overlay = document.querySelector('[data-swarm-overlay="true"]') as HTMLCanvasElement;
	const border = document.querySelector('[data-swarm-speaker-border="true"]') as HTMLElement;
	expect(overlay).not.toBeNull();
	expect(border).not.toBeNull();

	// Reproduces exact Codex timestamps: zero premature canvas flash-back & honors returnSec=11
	stage.render(6.933333);
	const s693 = bridge.render(6.933333);
	expect(s693.canvasOpacity).toBe(0);
	expect(s693.metalOpacity).toBe(1);
	expect(overlay.style.visibility).toBe("hidden");
	expect(border.style.display).toBe("none");

	stage.render(6.983333);
	const s698 = bridge.render(6.983333);
	expect(s698.canvasOpacity).toBe(0);
	expect(s698.demoOpacity).toBeGreaterThan(0);
	expect(s698.speakerMode).toBe("fullscreen-demo");
	expect(speaker.style.visibility).toBe("visible");
	expect(border.style.display).toBe("none");

	stage.render(7.0);
	const s700 = bridge.render(7.0);
	expect(s700.canvasOpacity).toBe(0);
	expect(s700.demoOpacity).toBe(1);

	stage.render(10.1);
	const s101 = bridge.render(10.1);
	expect(s101.canvasOpacity).toBe(0); // explicit returnSec=11 not yet reached

	// Return at t=11.2 matches direct seek to t=1.0 PiP border & overlay visibility
	stage.render(11.2);
	const sBack = bridge.render(11.2);
	expect(sBack.canvasOpacity).toBe(1);
	expect(sBack.speakerMode).toBe("pip");
	expect(overlay.style.visibility).toBe("visible");
	expect(border.style.display).toBe("block");
});

it("P1-5: detects ancestor_occludes_peak on A(4s) > B > C(2s) and warns when both zoneId/targetId are omitted", async () => {
	document.body.innerHTML = `<div id="viewport"><div id="world"><section id="nested">
		<div id="a" data-swarm="rect" data-peak="4" style="background:#eee">
			<div id="b" data-swarm="rect" style="background:#ddd">
				<div id="c" data-swarm="rect" data-peak="2" style="background:#ccc"></div>
			</div>
		</div>
	</section></div></div>`;
	Object.defineProperties(byId("viewport"), {
		clientWidth: { value: 800 },
		clientHeight: { value: 600 },
	});
	box("world", 0, 0, 800, 600);
	box("nested", 0, 0, 600, 400);
	box("a", 20, 20, 400, 300);
	box("b", 40, 40, 320, 220);
	box("c", 60, 60, 180, 120);

	const stage = create().addZone({
		id: "nested",
		target: "#nested",
		start: 0,
		duration: 6,
		agents: 1,
	});
	await stage.ready;

	const diags = stage.getDiagnostics({
		beats: [{ startSec: 0, peakSec: 5.5, endSec: 6, motion: "reveal" }],
	});
	expect(diags).toContainEqual(
		expect.objectContaining({
			code: "ancestor_occludes_peak",
			severity: "error",
			elementId: "c",
		}),
	);
	expect(diags).toContainEqual(
		expect.objectContaining({
			code: "storyboard_peak_unmapped",
			zoneId: "nested",
		}),
	);

	// R3 P1-5: explicitly named but missing targetId must be severity "error"
	const missingDiags = stage.getDiagnostics({
		beats: [
			{ zoneId: "nested", targetId: "missing", startSec: 0, peakSec: 2, endSec: 3, motion: "pop" },
		],
	});
	expect(missingDiags).toContainEqual(
		expect.objectContaining({
			code: "storyboard_target_missing",
			severity: "error",
		}),
	);
});

it("R3 P0-3: preserves speaker PiP alignment across repeated renders and coordinates multiple sibling bridges on shared canvas", async () => {
	const speaker = document.createElement("video");
	speaker.id = "speaker";
	byId("viewport").append(speaker);
	const metalA = document.createElement("video");
	const metalB = document.createElement("video");
	metalA.pause = () => undefined;
	metalB.pause = () => undefined;

	const stage = runtime()
		.ZakiVFX.cursorSwarm.createStage({
			viewport: "#viewport",
			canvas: "#world",
			speaker,
			sound: false,
		})
		.addZone({ id: "z", target: "#zone", start: 0, duration: 12, agents: 1 });

	// Create bridges BEFORE stage.ready to ensure empty early inline styles never clobber PiP
	const bridgeA = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo: metalA,
		speaker,
		reuseBaseVideoForDemo: true,
		segments: { metalStartSec: 1, metalEndSec: 3, demoStartSec: 3, demoEndSec: 5 },
	});
	const bridgeB = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo: metalB,
		speaker,
		reuseBaseVideoForDemo: true,
		segments: { metalStartSec: 8, metalEndSec: 10, demoStartSec: 10, demoEndSec: 11 },
	});
	await stage.ready;

	const border = document.querySelector('[data-swarm-speaker-border="true"]') as HTMLElement;
	const overlay = document.querySelector('[data-swarm-overlay="true"]') as HTMLCanvasElement;

	// While bridgeA is active at t=2s, rendering inactive bridgeB must NOT restore canvas/overlay
	stage.render(2);
	bridgeA.render(2);
	bridgeB.render(2);
	expect(byId("world").style.opacity).toBe("0");
	expect(overlay.style.visibility).toBe("hidden");
	expect(border.style.display).toBe("none");

	// Repeated renders after returning to PiP at t=5.5s keep speaker & border aligned identically
	const snapshots: string[][] = [];
	for (const t of [0.5, 2, 4, 5.5, 5.5]) {
		stage.render(t);
		bridgeA.render(t);
		bridgeB.render(t);
		if (t === 5.5) {
			snapshots.push([
				speaker.style.width,
				speaker.style.left,
				border.style.width,
				border.style.left,
			]);
		}
	}
	expect(snapshots).toHaveLength(2);
	expect(snapshots[0][0]).toBe(snapshots[0][2]);
	expect(snapshots[0][1]).toBe(snapshots[0][3]);
	expect(snapshots[0]).toEqual(snapshots[1]);
});

it("R4: aligns speaker video and border on the very first frame after returning from fullscreen demo across zones (forward, backward, direct seek, repeat)", async () => {
	document.body.innerHTML = `<div id="viewport"><div id="world">
		<div id="a"><div data-swarm="rect" id="a1"></div></div>
		<div id="b"><div data-swarm="rect" id="b1"></div></div>
	</div></div>`;
	const speaker = document.createElement("video");
	speaker.id = "speaker";
	byId("viewport").append(speaker);
	const metal = document.createElement("video");
	metal.pause = () => undefined;

	Object.defineProperties(byId("viewport"), {
		clientWidth: { value: 800 },
		clientHeight: { value: 600 },
	});
	box("world", 0, 0, 1600, 600);
	box("a", 0, 0, 800, 600);
	box("a1", 10, 40, 180, 140);
	box("b", 800, 0, 800, 600);
	box("b1", 1400, 30, 190, 160);

	const stage = runtime()
		.ZakiVFX.cursorSwarm.createStage({
			viewport: "#viewport",
			canvas: "#world",
			speaker,
			sound: false,
		})
		.addZone({ id: "a", target: "#a", start: 0, duration: 4, agents: 1 })
		.addZone({ id: "b", target: "#b", start: 4, duration: 4, agents: 1 });
	const bridge = runtime().ZakiVFX.createTransitionBridge({
		canvas: "#world",
		metalVideo: metal,
		speaker,
		reuseBaseVideoForDemo: true,
		segments: { metalStartSec: 1, metalEndSec: 2, demoStartSec: 2, demoEndSec: 5 },
	});
	await stage.ready;
	const border = document.querySelector('[data-swarm-speaker-border="true"]') as HTMLElement;

	// Forward traversal across zone boundary a(right=630px) -> fullscreen demo -> b(left=34px)
	const samples: Array<[number, string, string]> = [];
	for (const t of [0.5, 1.5, 2.5, 4.5, 5.5, 5.5]) {
		stage.render(t);
		bridge.render(t);
		samples.push([t, speaker.style.left, border.style.left]);
	}
	// Very first frame at 5.5s AND repeated frame at 5.5s must both be 34px aligned
	expect(samples[4][1]).toBe(samples[4][2]);
	expect(samples[5][1]).toBe(samples[5][2]);
	expect(samples[4][1]).toBe("34px");

	// Backward seek back across demo into zone a must immediately align at 630px
	stage.render(0.5);
	bridge.render(0.5);
	expect(speaker.style.left).toBe(border.style.left);
	expect(speaker.style.left).toBe("630px");

	// Direct jump straight to 5.5s matches forward traversal
	stage.render(5.5);
	bridge.render(5.5);
	expect(speaker.style.left).toBe(border.style.left);
	expect(speaker.style.left).toBe("34px");
});

it("schedules independent elements in EDF order without fabricating false cursor-lane peak_delayed_by_dependency errors", async () => {
	document.body.innerHTML = `<div id="viewport"><div id="world"><section id="z">
		<div id="card1" data-swarm="rect" data-peak="32.4" style="background:#eee"></div>
		<div id="card2" data-swarm="rect" data-peak="33.5" style="background:#eee"></div>
		<div id="card3" data-swarm="rect" data-peak="34.3" style="background:#eee"></div>
		<div id="line7" data-swarm="line" data-peak="31.6" style="background:#333"></div>
		<div id="line8" data-swarm="line" data-peak="32.8" style="background:#333"></div>
		<div id="line9" data-swarm="line" data-peak="33.8" style="background:#333"></div>
	</section></div></div>`;
	Object.defineProperties(byId("viewport"), {
		clientWidth: { value: 1920 },
		clientHeight: { value: 1080 },
	});
	box("world", 0, 0, 1920, 1080);
	box("z", 0, 0, 1920, 1080);
	box("card1", 100, 100, 200, 120);
	box("card2", 400, 100, 200, 120);
	box("card3", 700, 100, 200, 120);
	box("line7", 300, 160, 100, 4);
	box("line8", 600, 160, 100, 4);
	box("line9", 900, 160, 100, 4);

	for (const agents of [1, 3]) {
		const stage = create().addZone({
			id: "z",
			target: "#z",
			start: 30,
			duration: 6,
			agents,
		});
		await stage.ready;
		const diags = stage.getDiagnostics();
		expect(diags.filter((d) => d.severity === "error")).toEqual([]);
		// At each line's peakSec it must already be fully painted (opacity restored)
		stage.render(31.6);
		expect(byId("line7").style.opacity).toBe("");
		stage.render(32.8);
		expect(byId("line8").style.opacity).toBe("");
		stage.render(33.8);
		expect(byId("line9").style.opacity).toBe("");
	}

	// Genuine structural dependency conflict (master finishes after its duplicate's peak) must still fail
	document.body.innerHTML = `<div id="viewport"><div id="world"><section id="z2">
		<div id="m" data-swarm="master" data-master-id="m" data-peak="33.5" style="background:#eee"></div>
		<div id="d" data-swarm="duplicate" data-master="m" data-peak="31.6" style="background:#eee"></div>
	</section></div></div>`;
	box("world", 0, 0, 1920, 1080);
	box("z2", 0, 0, 1920, 1080);
	box("m", 100, 100, 200, 120);
	box("d", 400, 100, 200, 120);
	const conflictStage = create().addZone({
		id: "z2",
		target: "#z2",
		start: 30,
		duration: 6,
		agents: 4,
	});
	await conflictStage.ready;
	expect(conflictStage.getDiagnostics()).toContainEqual(
		expect.objectContaining({
			code: "peak_delayed_by_dependency",
			severity: "error",
			elementId: "d",
			blockingElementId: "m",
		}),
	);
});
