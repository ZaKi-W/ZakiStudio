import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildH264EncodeArgs,
	parseFfmpegProbeStderr,
	pickPreferredH264Encoder,
} from "./vfx-ffmpeg-encoder";
import {
	ensureMetalStageHelperFile,
	getBundledMetalHelperPath,
	getMetalStageSourceDir,
	METAL_STAGE_CARRIERS,
	METAL_STAGE_RIGS,
	prepareMetalTexture,
	probeFfmpegCapabilities,
	probeMetalStage,
	renderMetalStageClip,
	resolveSafeWorkspacePath,
	validateMetalRenderRequest,
} from "./vfx-metal-stage";
import { resolveVfxFfmpeg } from "./vfx-packaging-service";
import { assertSafeWorkspacePath } from "./vfx-path-guard";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempWorkspace() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zaki-metal-stage-"));
	tempDirs.push(dir);
	await fs.mkdir(path.join(dir, "input", "assets"), { recursive: true });
	await fs.mkdir(path.join(dir, "work"), { recursive: true });
	await fs.mkdir(path.join(dir, "output", "assets"), { recursive: true });
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

// Pure math mirrors of Metal SDF primitives in core/common.metal & carriers/carrier_*.metal
// to verify axial first-hit outer surfaces cross-platform (including Linux CI without Metal).
function sdRoundBox(p: [number, number, number], b: [number, number, number], r: number): number {
	const qx = Math.abs(p[0]) - b[0];
	const qy = Math.abs(p[1]) - b[1];
	const qz = Math.abs(p[2]) - b[2];
	const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
	return out + Math.min(Math.max(qx, qy, qz), 0) - r;
}

function sdBox2D(px: number, py: number, bx: number, by: number, r: number): number {
	const qx = Math.abs(px) - bx;
	const qy = Math.abs(py) - by;
	return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCylinderZ(p: [number, number, number], r: number, h: number): number {
	const dx = Math.hypot(p[0], p[1]) - r;
	const dy = Math.abs(p[2]) - h;
	return Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
}

function marchAxialRay(
	mapFn: (p: [number, number, number]) => { dist: number; matId: number; faceMask: number },
	origin: [number, number, number],
	dir: [number, number, number],
) {
	let t = 0;
	for (let step = 0; step < 200; step++) {
		const p: [number, number, number] = [
			origin[0] + dir[0] * t,
			origin[1] + dir[1] * t,
			origin[2] + dir[2] * t,
		];
		const h = mapFn(p);
		if (h.dist < 0.0005) return { hit: true, pos: p, matId: h.matId, faceMask: h.faceMask };
		t += Math.max(h.dist * 0.7, 0.0005);
		if (t > 10) break;
	}
	return { hit: false, pos: origin, matId: -1, faceMask: 0 };
}

describe("P1-2/3/4/6: Metal stage path guard, LGPL encoder, CLI archive reuse & SDF surface geometry", () => {
	it("03/P1-4: blocks parent-directory symlinks in both main validator and live CLI process", async () => {
		const ws = await makeTempWorkspace();
		const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), "zaki-external-"));
		tempDirs.push(externalDir);
		const secretFile = path.join(externalDir, "secret.png");
		await fs.writeFile(secretFile, "DO-NOT-TOUCH", "utf8");

		await fs.symlink(externalDir, path.join(ws, "work", "escape-dir"));
		await fs.symlink(externalDir, path.join(ws, "output", "assets", "escape-out"));
		await fs.symlink(secretFile, path.join(ws, "work", "link.png"));

		await expect(
			assertSafeWorkspacePath(ws, "work/escape-dir/secret.png", ["work/"], { mustExist: true }),
		).rejects.toThrow(/Symlink rejected/i);
		await expect(
			assertSafeWorkspacePath(ws, "output/assets/escape-out/evil.mp4", ["output/assets/"], {
				mustExist: false,
			}),
		).rejects.toThrow(/Symlink rejected/i);
		await expect(
			assertSafeWorkspacePath(ws, "work/link.png", ["work/"], { mustExist: true }),
		).rejects.toThrow(/Symlink rejected/i);
		await expect(resolveSafeWorkspacePath(ws, "../secret.png", ["work/"], false)).rejects.toThrow();
		await expect(resolveSafeWorkspacePath(ws, "/etc/passwd", ["work/"], false)).rejects.toThrow();
		await expect(
			resolveSafeWorkspacePath(ws, "input/base-cut.mp4", ["output/assets/"], false),
		).rejects.toThrow();

		const nestedOut = await assertSafeWorkspacePath(
			ws,
			"output/assets/shots/shot-1.mp4",
			["output/assets/"],
			{ mustExist: false },
		);
		expect(nestedOut).toContain(path.join("output", "assets", "shots", "shot-1.mp4"));

		// Real CLI execution test with simulated GPU/FFmpeg helpers rejects symlink output & leaves external file intact
		const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "zaki-fake-cli-"));
		tempDirs.push(fakeBinDir);
		const fakeMetal = path.join(fakeBinDir, "fake-metal.mjs");
		const fakeFfmpeg = path.join(fakeBinDir, "fake-ffmpeg.mjs");
		await fs.writeFile(
			fakeMetal,
			`#!/usr/bin/env node\nif (process.argv.includes("--check")) { console.log(JSON.stringify({ available: true, device: "Mock GPU" })); process.exit(0); }\nprocess.stdout.write(Buffer.alloc(16));`,
			{ mode: 0o755 },
		);
		await fs.writeFile(
			fakeFfmpeg,
			`#!/usr/bin/env node\nconst a = process.argv.join(" ");\nif (a.includes("-encoders")) { console.log(" V....D h264_videotoolbox\\n A....D aac"); process.exit(0); }\nif (a.includes("-filters")) { console.log(" .. amix\\n T. alimiter\\n T. apad"); process.exit(0); }\n`,
			{ mode: 0o755 },
		);
		const helper = await ensureMetalStageHelperFile({
			workspaceDir: ws,
			ffmpegPath: fakeFfmpeg,
			binaryPathOverride: fakeMetal,
		});
		await expect(
			execFileAsync(process.execPath, [
				helper,
				"--carrier",
				"glass-card",
				"--rig",
				"flip-reveal",
				"--duration",
				"1",
				"--fps",
				"30",
				"--width",
				"320",
				"--height",
				"240",
				"--out",
				"output/assets/escape-out/evil.mp4",
			]),
		).rejects.toThrow();
		expect(await fs.readFile(secretFile, "utf8")).toBe("DO-NOT-TOUCH");
	});

	it("P1-3/P1-4: CLI reuses archived MP4s after clearing work/ (only 1 render call for 4 shots), preserves metadata, and consumes .capture.json", async () => {
		const ws = await makeTempWorkspace();
		const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), "zaki-sim-metal-"));
		tempDirs.push(fakeBinDir);
		const renderLog = path.join(fakeBinDir, "render-calls.log");
		const fakeMetal = path.join(fakeBinDir, "fake-metal.mjs");
		const fakeFfmpeg = path.join(fakeBinDir, "fake-ffmpeg.mjs");

		await fs.writeFile(
			fakeMetal,
			`#!/usr/bin/env node
import fs from "node:fs";
if (process.argv.includes("--check")) {
  console.log(JSON.stringify({ available: true, device: "Sim Metal GPU" }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(renderLog)}, process.argv.join(" ") + "\\n");
process.stdout.write(Buffer.alloc(32, 0x7f));
`,
			{ mode: 0o755 },
		);
		await fs.writeFile(
			fakeFfmpeg,
			`#!/usr/bin/env node
import fs from "node:fs";
const argv = process.argv.slice(2);
if (argv.includes("-encoders")) {
  console.log(" V....D h264_videotoolbox\\n A....D aac_at");
  process.exit(0);
}
if (argv.includes("-filters")) {
  console.log(" .. amix\\n T. alimiter\\n T. apad\\n .. scale\\n .. pad\\n .. concat");
  process.exit(0);
}
const outFile = argv[argv.length - 1];
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
fs.writeFileSync(outFile, Buffer.concat([Buffer.from("SIM-MP4:"), ...chunks]));
`,
			{ mode: 0o755 },
		);

		const helper = await ensureMetalStageHelperFile({
			workspaceDir: ws,
			ffmpegPath: fakeFfmpeg,
			binaryPathOverride: fakeMetal,
		});

		// Verify LGPL VideoToolbox probe via CLI
		const { stdout: checkOut } = await execFileAsync(process.execPath, [helper, "--check"]);
		const probeJson = JSON.parse(checkOut.trim());
		expect(probeJson.available).toBe(true);
		expect(probeJson.encoder.codec).toBe("h264_videotoolbox");
		expect(probeJson.capabilities).toMatchObject({
			gpu: true,
			silentVideoEncode: true,
			audioMix: true,
			fullExport: true,
		});

		// Round 1: Render 4 shots with design source, playback window, and shot #1 capture sidecar
		const archivedTexPaths: string[] = [];
		for (let i = 1; i <= 4; i++) {
			const texRel = `work/tex-${i}.png`;
			const designRel = `work/design-${i}.svg`;
			await fs.writeFile(path.join(ws, texRel), `PNG-DATA-${i}`);
			await fs.writeFile(path.join(ws, designRel), `<svg id="d${i}"/>`);
			if (i === 1) {
				await fs.writeFile(
					path.join(ws, `${texRel}.capture.json`),
					JSON.stringify({
						zoneId: "hero",
						timeSec: 3.5,
						crop: { x: 100, y: 50, width: 800, height: 400 },
						targetUv: { u0: 0, v0: 0, u1: 1, v1: 1 },
					}),
				);
			}
			const { stdout } = await execFileAsync(process.execPath, [
				helper,
				"--carrier",
				"glass-card",
				"--rig",
				"flip-reveal",
				"--material",
				"frosted-glass",
				"--texture",
				texRel,
				"--design-source",
				designRel,
				"--start-sec",
				String(i * 2),
				"--end-sec",
				String(i * 2 + 1),
				"--duration",
				"1",
				"--fps",
				"30",
				"--width",
				"320",
				"--height",
				"240",
				"--samples",
				"4",
				"--out",
				`output/assets/shot-${i}.mp4`,
			]);
			const res = JSON.parse(stdout.trim());
			expect(res.cached).toBe(false);
			expect(res.archivedTexture).toMatch(/^sources\/tex-/);
			if (i === 1) {
				// Auto-consumed aspect ratio 800/400 = 2.0 from capture sidecar
				expect(res.params.aspect).toBeCloseTo(2.0, 3);
				expect(res.captureMetadata?.zoneId).toBe("hero");
			}
			archivedTexPaths.push(`output/assets/${res.archivedTexture}`);
		}
		const callsRound1 = (await fs.readFile(renderLog, "utf8")).trim().split("\n");
		expect(callsRound1).toHaveLength(4);

		// Clear work/ completely (simulating archive restore with empty work/)
		await fs.rm(path.join(ws, "work"), { recursive: true, force: true });
		await fs.mkdir(path.join(ws, "work"), { recursive: true });
		await fs.writeFile(renderLog, "", "utf8");

		// Replace ONLY shot #3 texture, omitting --design-source / --start-sec / --end-sec on all 4 calls
		await fs.writeFile(path.join(ws, "work", "shot3-new.png"), "PNG-DATA-3-UPDATED");
		const round2Results: Array<{
			cached: boolean;
			reusedFromArchive: boolean;
			archivedDesignFile: string | null;
			playbackWindow: { startSec: number; endSec: number } | null;
		}> = [];
		for (let i = 1; i <= 4; i++) {
			const tex = i === 3 ? "work/shot3-new.png" : archivedTexPaths[i - 1];
			const { stdout } = await execFileAsync(process.execPath, [
				helper,
				"--carrier",
				"glass-card",
				"--rig",
				"flip-reveal",
				"--material",
				"frosted-glass",
				"--texture",
				tex,
				"--duration",
				"1",
				"--fps",
				"30",
				"--width",
				"320",
				"--height",
				"240",
				"--samples",
				"4",
				"--out",
				`output/assets/shot-${i}.mp4`,
			]);
			round2Results.push(JSON.parse(stdout.trim()));
		}

		// P1-3 crucial assertion: ONLY 1 render call happened in round 2 (shot #3); 1, 2, 4 reused archived MP4s!
		const callsRound2 = (await fs.readFile(renderLog, "utf8")).trim().split("\n").filter(Boolean);
		expect(callsRound2).toHaveLength(1);
		expect(round2Results[0].cached).toBe(true);
		expect(round2Results[0].reusedFromArchive).toBe(true);
		expect(round2Results[1].cached).toBe(true);
		expect(round2Results[2].cached).toBe(false);
		expect(round2Results[3].cached).toBe(true);

		// Existing designSource & playbackWindow were preserved (NOT overwritten with null)
		expect(round2Results[0].archivedDesignFile).toMatch(/^sources\/design-1-/);
		expect(round2Results[0].playbackWindow).toEqual({ startSec: 2, endSec: 3 });
		expect(round2Results[2].playbackWindow).toEqual({ startSec: 6, endSec: 7 });

		// R3 P1-3 & P1-4: corrupt cache (0-byte), missing outputSha256 (nohash), and texture swap clearing old crop + UV cacheKey
		await fs.writeFile(path.join(ws, "work", "swap-old.png"), "OLD-TEX");
		await fs.writeFile(
			path.join(ws, "work", "swap-old.png.capture.json"),
			JSON.stringify({
				crop: { width: 800, height: 400 },
				targetUv: { u0: 0.2, v0: 0.2, u1: 0.5, v1: 0.7 },
			}),
		);
		await fs.writeFile(path.join(ws, "work", "swap-new.png"), "NEW-TEX");
		const runHelper = async (outRel: string, texRel: string, extra: string[] = []) => {
			const { stdout } = await execFileAsync(process.execPath, [
				helper,
				"--carrier",
				"glass-card",
				"--rig",
				"flip-reveal",
				"--material",
				"frosted-glass",
				"--texture",
				texRel,
				"--duration",
				"1",
				"--fps",
				"30",
				"--width",
				"320",
				"--height",
				"240",
				"--samples",
				"4",
				"--out",
				outRel,
				...extra,
			]);
			return JSON.parse(stdout.trim());
		};
		const sOld = await runHelper("output/assets/swap.mp4", "work/swap-old.png");
		const sNew1 = await runHelper("output/assets/swap.mp4", "work/swap-new.png");
		const sNew2 = await runHelper("output/assets/swap.mp4", "work/swap-new.png");
		const sNewUv = await runHelper("output/assets/swap.mp4", "work/swap-new.png", [
			"--uv",
			"0.1,0.1,0.9,0.9",
		]);
		expect(sOld.params.aspect).toBeCloseTo(2, 3);
		expect(sOld.params.uvRect).toEqual([0.2, 0.2, 0.5, 0.7]);
		expect(sNew1.captureMetadata).toBeNull();
		expect(sNew1.params.aspect).toBe(0);
		expect(sNew1.params.uvRect).toEqual([0, 0, 1, 1]);
		expect(sNew2.cacheKey).toBe(sNew1.cacheKey);
		expect(sNew2.cached).toBe(true);
		expect(sNewUv.cacheKey).not.toBe(sNew1.cacheKey);
		expect(sNewUv.params.uvRect).toEqual([0.1, 0.1, 0.9, 0.9]);

		// Corrupt cache (0-byte) must NOT overwrite intact archive; nohash archive must NOT be trusted
		const goodMp4Path = path.join(ws, "output/assets/swap.mp4");
		const goodMetaPath = `${goodMp4Path}.meta.json`;
		const badCachePath = path.join(ws, "work/metal-cache", `${sNewUv.cacheKey}.mp4`);
		await fs.writeFile(badCachePath, "");
		const recovered = await runHelper("output/assets/swap.mp4", "work/swap-new.png", [
			"--uv",
			"0.1,0.1,0.9,0.9",
		]);
		expect(recovered.reusedFromArchive).toBe(true);
		expect((await fs.readFile(goodMp4Path, "utf8")).length).toBeGreaterThan(0);

		// Missing outputSha256 + broken archive file forces fresh re-render
		const metaNoHash = JSON.parse(await fs.readFile(goodMetaPath, "utf8"));
		delete metaNoHash.outputSha256;
		await fs.writeFile(goodMetaPath, JSON.stringify(metaNoHash));
		await fs.rm(badCachePath, { force: true });
		await fs.writeFile(goodMp4Path, "corrupted");
		const rebuilt = await runHelper("output/assets/swap.mp4", "work/swap-new.png", [
			"--uv",
			"0.1,0.1,0.9,0.9",
		]);
		expect(rebuilt.cached).toBe(false);
		expect(await fs.readFile(goodMp4Path, "utf8")).not.toBe("corrupted");

		// R4: Overwriting the same texture path in place invalidates stale .capture.json (with or without pngSha256)
		const sameTexRel = "work/in-place.png";
		await fs.writeFile(path.join(ws, sameTexRel), "CONTENT-A");
		await fs.writeFile(
			path.join(ws, `${sameTexRel}.capture.json`),
			JSON.stringify({
				crop: { width: 800, height: 400 },
				targetUv: { u0: 0.1, v0: 0.25, u1: 0.9, v1: 0.75 },
			}),
		);
		const firstInPlace = await runHelper("output/assets/in-place.mp4", sameTexRel);
		expect(firstInPlace.params.aspect).toBeCloseTo(2, 3);
		expect(firstInPlace.params.uvRect).toEqual([0.1, 0.25, 0.9, 0.75]);

		await fs.writeFile(path.join(ws, sameTexRel), "CONTENT-B");
		const overwrittenInPlace = await runHelper("output/assets/in-place.mp4", sameTexRel);
		await fs.writeFile(path.join(ws, "work/control-b.png"), "CONTENT-B");
		const controlB = await runHelper("output/assets/control-b.mp4", "work/control-b.png");
		expect(overwrittenInPlace.params.aspect).toBe(controlB.params.aspect);
		expect(overwrittenInPlace.params.uvRect).toEqual(controlB.params.uvRect);
	});

	it("validates render parameters strictly and supports LGPL VideoToolbox + ffmpeg stderr fallback probing", async () => {
		const ws = await makeTempWorkspace();
		const baseReq = {
			workspaceDir: ws,
			carrier: "glass-card" as const,
			rig: "flip-reveal" as const,
			durationSec: 2,
			out: "output/assets/card.mp4",
			ffmpegPath: "/usr/bin/ffmpeg",
		};
		expect(() => validateMetalRenderRequest(baseReq)).not.toThrow();
		expect(() => validateMetalRenderRequest({ ...baseReq, durationSec: 99 })).toThrow();
		expect(() => validateMetalRenderRequest({ ...baseReq, samples: 128 })).toThrow();
		expect(() => validateMetalRenderRequest({ ...baseReq, bg: "not-a-color" })).toThrow();
		expect(() =>
			validateMetalRenderRequest({ ...baseReq, out: "output/assets/card.mov" }),
		).toThrow();

		// LGPL macOS build without libx264 chooses h264_videotoolbox cleanly
		expect(pickPreferredH264Encoder(["h264_videotoolbox"], "darwin")).toBe("h264_videotoolbox");
		expect(buildH264EncodeArgs("h264_videotoolbox", "metal-clip")).toContain("h264_videotoolbox");

		// Fallback ffmpeg -i stderr parser preserves NTSC fractional frame rates without ffprobe
		const parsedNtsc = parseFfmpegProbeStderr(
			"Duration: 00:01:23.45, start: 0.000000\nStream #0:0: Video: h264, yuv420p, 1920x1080, 29.97 fps, 29.97 tbr\nStream #0:1: Audio: aac, 48000 Hz",
		);
		expect(parsedNtsc).toMatchObject({
			width: 1920,
			height: 1080,
			fpsRational: "30000/1001",
			hasAudio: true,
		});
		expect(parsedNtsc.durationSec).toBeCloseTo(83.45, 2);
	});

	it("05: reports GPU, encoder, and audio filter capabilities separately and degrades cleanly on non-macOS", async () => {
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		try {
			const res = await probeMetalStage({ ffmpegPath: null });
			expect(res.available).toBe(false);
			expect(res.platform).toBe("win32");
			expect(res.device).toBeNull();
			expect(res.gpu.available).toBe(false);
			expect(res.encoder.available).toBe(false);
			expect(res.audioFilters.available).toBe(false);
			expect(res.capabilities.fullExport).toBe(false);
			expect(res.reason).toContain("macOS");
			expect(res.carriers).toEqual(METAL_STAGE_CARRIERS);
			expect(res.rigs).toEqual(METAL_STAGE_RIGS);
			expect(res.fallback).toContain("createFallback3DStage");
		} finally {
			Object.defineProperty(process, "platform", { value: original, configurable: true });
		}

		const badFf = await probeFfmpegCapabilities("/nonexistent/ffmpeg-missing");
		expect(badFf.encoder.available).toBe(false);
		expect(badFf.silentVideoEncode).toBe(false);
		expect(badFf.audioFilters.available).toBe(false);
	});

	it("05/08/P1-6: verifies packaging manifest, optics.metal safety, and axial first-hit outer surfaces for iphone lenses & ai-chip pads", async () => {
		const root = process.cwd();
		const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as {
			scripts: Record<string, string>;
		};
		expect(pkg.scripts["build:native:mac"]).toContain("build-macos-metal-stage-helper.mjs");
		expect(pkg.scripts["build:mac"]).toContain(
			"fetch:ffmpeg:mac && npm run build:native:metal:mac",
		);

		const builderCfg = await fs.readFile(path.join(root, "electron-builder.json5"), "utf8");
		expect(builderCfg).toContain("electron/ai-edition/native-engines/metal-stage");

		// R3 P1-2: CI workflow stages metal-stage-render + LGPL ffmpeg after fetch:ffmpeg:mac,
		// and before-pack.cjs enforces metal-stage-render, ffmpeg, and ffprobe in MAC_REQUIRED.
		const buildYml = await fs.readFile(path.join(root, ".github/workflows/build.yml"), "utf8");
		const fetchIdx = buildYml.indexOf("npm run fetch:ffmpeg:mac");
		const metalAfterFetchIdx = buildYml.indexOf("npm run build:native:metal:mac", fetchIdx);
		expect(fetchIdx).toBeGreaterThan(-1);
		expect(metalAfterFetchIdx).toBeGreaterThan(fetchIdx);

		const beforePack = await fs.readFile(path.join(root, "scripts/before-pack.cjs"), "utf8");
		expect(beforePack).toContain('"metal-stage-render"');
		expect(beforePack).toContain('"ffmpeg"');
		expect(beforePack).toContain('"ffprobe"');

		const opticsSrc = await fs.readFile(
			path.join(
				root,
				"electron",
				"ai-edition",
				"native-engines",
				"metal-stage",
				"core",
				"optics.metal",
			),
			"utf8",
		);
		expect(opticsSrc).not.toMatch(/pow\(\s*\([^)]*-\s*sweepPos/);
		expect(opticsSrc).toContain("evalSoftShadow");
		expect(opticsSrc).toContain("evalAmbientOcclusion");

		// P1-6 numerical axial first-hit verification for iphone carrier geometry
		const mapIphone = (p: [number, number, number]) => {
			const bodyR = 0.024;
			const bodyB: [number, number, number] = [0.456, 0.936, 0.04];
			const outerD = bodyB[2] + bodyR;
			const bodyD = sdRoundBox(p, bodyB, bodyR);
			const plateauD = sdRoundBox(
				[p[0] + 0.15, p[1] - 0.56, p[2] + outerD + 0.01],
				[0.186, 0.196, 0.014],
				0.014,
			);
			const lensZ = -0.114;
			const lensesD = Math.min(
				sdCylinderZ([p[0] + 0.23, p[1] - 0.64, p[2] - lensZ], 0.06, 0.016),
				sdCylinderZ([p[0] + 0.23, p[1] - 0.48, p[2] - lensZ], 0.06, 0.016),
				sdCylinderZ([p[0] + 0.07, p[1] - 0.56, p[2] - lensZ], 0.06, 0.016),
			);
			const cands = [
				{ dist: bodyD, matId: p[2] > 0 ? 2 : 0, faceMask: p[2] > 0 ? 1 : 0 },
				{ dist: plateauD, matId: 1, faceMask: 0 },
				{ dist: lensesD, matId: 3, faceMask: 0 },
			];
			return cands.sort((a, b) => a.dist - b.dist)[0];
		};

		const hitLens = marchAxialRay(mapIphone, [-0.23, 0.64, -2], [0, 0, 1]);
		const hitPlateau = marchAxialRay(mapIphone, [-0.07, 0.68, -2], [0, 0, 1]);
		const hitBack = marchAxialRay(mapIphone, [0.2, -0.2, -2], [0, 0, 1]);
		expect(hitLens.matId).toBe(3);
		expect(hitPlateau.matId).toBe(1);
		expect(hitBack.matId).toBe(0);
		expect(hitLens.pos[2]).toBeLessThan(hitPlateau.pos[2] - 0.02);
		expect(hitPlateau.pos[2]).toBeLessThan(hitBack.pos[2] - 0.03);

		// P1-6 numerical axial first-hit verification for ai-chip carrier geometry
		const mapChip = (p: [number, number, number]) => {
			const subD = sdRoundBox(p, [0.74, 0.74, 0.03], 0.018);
			const ihsD = sdRoundBox([p[0], p[1], p[2] - 0.066], [0.51, 0.51, 0.026], 0.016);
			const seamD = Math.max(
				sdRoundBox([p[0], p[1], p[2] - 0.052], [0.579, 0.579, 0.01], 0.006),
				-sdRoundBox([p[0], p[1], p[2] - 0.052], [0.538, 0.538, 0.024], 0.006),
			);
			const padSpace = 0.08;
			const frac = (v: number) => v - Math.floor(v);
			const cx = Math.abs(frac(p[0] / padSpace + 0.5) - 0.5) * padSpace;
			const cy = Math.abs(frac(p[1] / padSpace + 0.5) - 0.5) * padSpace;
			const ring = Math.max(
				sdBox2D(p[0], p[1], 0.715, 0.715, 0.015),
				-sdBox2D(p[0], p[1], 0.615, 0.615, 0.015),
			);
			const padsD = Math.max(
				Math.max(ring, Math.abs(p[2] - 0.056) - 0.01),
				Math.max(cx - 0.024, cy - 0.024),
			);
			const cands = [
				{ dist: subD, matId: 0, faceMask: 0 },
				{ dist: ihsD, matId: 1, faceMask: 1 },
				{ dist: seamD, matId: 4, faceMask: 0 },
				{ dist: padsD, matId: 1, faceMask: 0 },
			];
			return cands.sort((a, b) => a.dist - b.dist)[0];
		};

		const hitIhs = marchAxialRay(mapChip, [0, 0, 2], [0, 0, -1]);
		const hitSeam = marchAxialRay(mapChip, [0.565, 0, 2], [0, 0, -1]);
		const hitPad = marchAxialRay(mapChip, [0.64, 0, 2], [0, 0, -1]);
		const hitSub = marchAxialRay(mapChip, [0.68, 0.68, 2], [0, 0, -1]);
		expect(hitIhs.matId).toBe(1);
		expect(hitSeam.matId).toBe(4);
		expect(hitPad.matId).toBe(1);
		expect(hitSub.matId).toBe(0);
		expect(hitIhs.pos[2]).toBeGreaterThan(hitSeam.pos[2] + 0.03);
		expect(hitSeam.pos[2]).toBeGreaterThan(hitSub.pos[2] + 0.015);
		expect(hitPad.pos[2]).toBeGreaterThan(hitSub.pos[2] + 0.015);
	});
});

const isDarwin = process.platform === "darwin";

describe.skipIf(!isDarwin)("Metal 3D stage macOS GPU integration", () => {
	it("probes real Apple GPU, verifies axial GPU surface hits (P1-6), archives portable textures & supports selective re-render", async () => {
		const ffmpegPath = resolveVfxFfmpeg();
		expect(ffmpegPath).toBeTruthy();
		if (!ffmpegPath) return;

		const ws = await makeTempWorkspace();
		const probe = await probeMetalStage({ ffmpegPath });
		expect(probe.available).toBe(true);
		expect(probe.gpu.available).toBe(true);
		expect(probe.encoder.available).toBe(true);
		expect(probe.audioFilters.available).toBe(true);
		expect(probe.capabilities.multiClipBake).toBe(true);
		expect(probe.capabilities.fullExport).toBe(true);
		expect(probe.device).toBeTruthy();

		// Verify real GPU axial hits & shader compile check (--check --shader-dir)
		const bin = probe.gpu.helperPath ?? getBundledMetalHelperPath();
		expect(bin).toBeTruthy();
		if (bin) {
			const shaderDir = getMetalStageSourceDir();
			const { stdout: checkOut } = await execFileAsync(bin, ["--check", "--shader-dir", shaderDir]);
			expect(JSON.parse(checkOut.trim())).toMatchObject({
				available: true,
				shadersCompiled: true,
				verifiedCarriers: 5,
			});
			const { stdout: lensOut } = await execFileAsync(bin, [
				"--shader-dir",
				shaderDir,
				"--carrier",
				"iphone",
				"--probe-ray",
				"-0.23,0.64,-2,0,0,1",
			]);
			expect(JSON.parse(lensOut.trim())).toMatchObject({ hit: true, matId: 3 });

			const { stdout: padOut } = await execFileAsync(bin, [
				"--shader-dir",
				shaderDir,
				"--carrier",
				"ai-chip",
				"--probe-ray",
				"0.64,0,2,0,0,-1",
			]);
			expect(JSON.parse(padOut.trim())).toMatchObject({ hit: true, matId: 1 });
		}

		// Render & verify archive reuse on real GPU
		const rawImg = path.join(ws, "work", "raw.png");
		await execFileAsync(ffmpegPath, [
			"-y",
			"-f",
			"lavfi",
			"-i",
			"color=c=0x224488:s=320x200:d=1",
			"-frames:v",
			"1",
			rawImg,
		]);
		await prepareMetalTexture({
			workspaceDir: ws,
			ffmpegPath,
			sourceType: "image",
			sourcePath: "work/raw.png",
			width: 320,
			height: 200,
			out: "work/tex-1.png",
		});
		const r1 = await renderMetalStageClip({
			workspaceDir: ws,
			carrier: "glass-card",
			rig: "flip-reveal",
			material: "frosted-glass",
			texture: "work/tex-1.png",
			playbackWindow: { startSec: 2, endSec: 2.4 },
			durationSec: 0.4,
			fps: 15,
			width: 320,
			height: 240,
			samples: 4,
			out: "output/assets/shot-1.mp4",
			ffmpegPath,
		});
		expect(r1.cached).toBe(false);

		// Clear work/ and verify archived MP4 reuse without GPU re-render
		const meta1 = JSON.parse(await fs.readFile(r1.metadataPath, "utf8"));
		await fs.rm(path.join(ws, "work"), { recursive: true, force: true });
		await fs.mkdir(path.join(ws, "work"), { recursive: true });
		const r2 = await renderMetalStageClip({
			workspaceDir: ws,
			carrier: "glass-card",
			rig: "flip-reveal",
			material: "frosted-glass",
			texture: `output/assets/${meta1.archivedTexture}`,
			durationSec: 0.4,
			fps: 15,
			width: 320,
			height: 240,
			samples: 4,
			out: "output/assets/shot-1.mp4",
			ffmpegPath,
		});
		expect(r2.cached).toBe(true);
		expect(r2.reusedFromArchive).toBe(true);
	}, 30_000);
});
