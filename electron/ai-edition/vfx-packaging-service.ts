// Autonomous AI VFX Packaging Service (strictly post-edit, non-destructive).
//
// Core architectural guarantees:
// 1. STRICT EDIT ISOLATION: The edited AxcutDocument (clips, trims, order) is
//    strictly read-only input. Nothing in this service ever mutates the
//    project document or original media files.
// 2. DEDICATED PACKAGING WORKSPACE: Each project gets an isolated directory
//    `<userData>/vfx-packaging/<projectId>/` with:
//      - `input/base-cut.mp4`     (baked read-only master from the finished cut)
//      - `input/transcript.json`  (virtual-timeline aligned speech segments)
//      - `input/project-context.json` (dimensions, fps, duration, metadata)
//      - `work/`                  (AI's unrestricted creative sandbox)
//      - `output/packaged.mp4`    (final AI-packaged video deliverable)
//      - `versions/`              (immutable archived packaged versions)
// 3. FULL AI CONTROL: Launches Antigravity (`agy`) or Codex (`codex`) directly
//    against the workspace with full tool/code/ffmpeg/render authority so the
//    AI truly directs, codes, renders, visually inspects, and iterates the
//    packaged video — not just slapping static overlays on top.

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, constants as fsConstants, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AxcutDocument } from "../../src/lib/ai-edition/schema";
import { isExecutableFile, resolveFfmpeg } from "../media/audioPeaks";
import { runAntigravityTurn } from "./antigravity-cli";
import { buildCodexSpawnEnv, findCodexBinary } from "./codex-discovery";
import {
	ensureSceneRuntimeFile,
	ensureSnapHelperFile,
	exportVfxSceneToMp4,
	VfxSnapshotServer,
} from "./vfx-scene-runtime";

const execFileAsync = promisify(execFile);

export type VfxEngineId = "antigravity-cli" | "codex-cli";

export interface VfxToolLogEntry {
	name: string;
	ok: boolean;
	summary?: string;
}

export interface VfxChatMessage {
	id: string;
	role: "user" | "assistant";
	content: string;
	createdAt: string;
	engine?: VfxEngineId;
	model?: string;
	thinking?: string;
	toolCalls?: VfxToolLogEntry[];
	versionId?: string;
	durationMs?: number;
	error?: string;
}

export interface VfxBaseCutInfo {
	filePath: string;
	editFingerprint: string;
	bakedAt: string;
	durationSec: number;
	width: number;
	height: number;
	fps: number;
	hasAudio: boolean;
	fileSizeBytes: number;
}

export interface VfxPackagedVersion {
	id: string;
	label: string;
	/** "scene" = instant real-time HTML/Canvas/WebGL/CSS composition (zero render wait);
	 *  "video" = pre-rendered MP4 deliverable. */
	kind: "scene" | "video";
	filePath: string;
	createdAt: string;
	prompt: string;
	summary: string;
	engine: VfxEngineId;
	model: string;
	editFingerprint: string;
	conversationId: string | null;
	durationSec: number;
	fileSizeBytes: number;
}

export interface VfxChatSession {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	messages: VfxChatMessage[];
	conversationId: string | null;
}

export interface VfxChatSessionSummary {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	messageCount: number;
}

export interface VfxProjectState {
	projectId: string;
	workspaceDir: string;
	baseCut: VfxBaseCutInfo | null;
	baseCutStale: boolean;
	currentEditFingerprint: string;
	versions: VfxPackagedVersion[];
	activeVersionId: string | null;
	messages: VfxChatMessage[];
	conversationId: string | null;
	sessions: VfxChatSessionSummary[];
	activeSessionId: string | null;
	engine: VfxEngineId;
	model: string;
	running: boolean;
}

export interface VfxEventSink {
	stage?: (
		stage: "baking" | "running" | "archiving" | "exporting" | "done",
		message: string,
	) => void;
	exportProgress?: (progress: { frame: number; totalFrames: number; percent: number }) => void;
	text?: (delta: string) => void;
	thinking?: (delta: string) => void;
	toolStart?: (name: string, args: unknown) => void;
	toolEnd?: (name: string, ok: boolean, summary?: string) => void;
	error?: (message: string) => void;
}

export interface KeptMediaSegment {
	assetId: string;
	filePath: string;
	sourceStartSec: number;
	sourceEndSec: number;
	virtualStartSec: number;
	virtualEndSec: number;
}

interface PersistedVfxState {
	projectId: string;
	baseCut: VfxBaseCutInfo | null;
	versions: VfxPackagedVersion[];
	activeVersionId: string | null;
	messages: VfxChatMessage[];
	conversationId: string | null;
	sessions: VfxChatSession[];
	activeSessionId: string | null;
	engine: VfxEngineId;
	model: string;
}

interface VideoProbeInfo {
	durationSec: number;
	width: number;
	height: number;
	fps: number;
	hasAudio: boolean;
}

/**
 * Computes a deterministic fingerprint of the edited timeline (clips + trims +
 * asset paths). Used to detect if the user returned to Edit mode and changed
 * their cut after baking `base-cut.mp4`.
 */
export function computeEditFingerprint(document: AxcutDocument): string {
	const assetPaths = new Map<string, string>();
	for (const asset of document.assets) {
		assetPaths.set(asset.id, asset.originalPath ?? "");
	}
	const payload = {
		clips: document.timeline.clips.map((c) => ({
			id: c.id,
			assetId: c.assetId,
			path: assetPaths.get(c.assetId) ?? "",
			start: Math.round(c.sourceStartSec * 1000),
			end: c.sourceEndSec !== undefined ? Math.round(c.sourceEndSec * 1000) : null,
		})),
		trims: document.timeline.trimRanges.map((t) => ({
			clipId: t.clipId ?? null,
			assetId: t.assetId,
			start: Math.round(t.startSec * 1000),
			end: Math.round(t.endSec * 1000),
		})),
	};
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/**
 * Resolves the exact ordered list of kept source segments from an edited
 * AxcutDocument after subtracting all trim ranges from each clip.
 */
export function computeKeptSegments(document: AxcutDocument): KeptMediaSegment[] {
	const assetsById = new Map(document.assets.map((a) => [a.id, a]));
	const segments: KeptMediaSegment[] = [];
	let virtualCursor = 0;

	for (const clip of document.timeline.clips) {
		const asset = assetsById.get(clip.assetId);
		const filePath = asset?.originalPath?.trim();
		if (!filePath) continue;

		const clipStart = Math.max(0, clip.sourceStartSec);
		const rawEnd = clip.sourceEndSec ?? asset?.durationSec ?? clipStart;
		const clipEnd = Math.max(clipStart, rawEnd);
		if (clipEnd - clipStart <= 0.01) continue;

		const matchingTrims = document.timeline.trimRanges
			.filter((trim) => {
				if (trim.clipId) return trim.clipId === clip.id;
				return trim.assetId === clip.assetId;
			})
			.map((trim) => ({
				start: Math.max(clipStart, trim.startSec),
				end: Math.min(clipEnd, trim.endSec),
			}))
			.filter((t) => t.end - t.start > 0.005)
			.sort((a, b) => a.start - b.start);

		// Merge overlapping trims
		const mergedTrims: Array<{ start: number; end: number }> = [];
		for (const trim of matchingTrims) {
			const prev = mergedTrims.at(-1);
			if (prev && trim.start <= prev.end + 0.005) {
				prev.end = Math.max(prev.end, trim.end);
			} else {
				mergedTrims.push({ ...trim });
			}
		}

		let cursor = clipStart;
		for (const trim of mergedTrims) {
			if (trim.start - cursor > 0.02) {
				const dur = trim.start - cursor;
				segments.push({
					assetId: clip.assetId,
					filePath,
					sourceStartSec: cursor,
					sourceEndSec: trim.start,
					virtualStartSec: virtualCursor,
					virtualEndSec: virtualCursor + dur,
				});
				virtualCursor += dur;
			}
			cursor = Math.max(cursor, trim.end);
		}
		if (clipEnd - cursor > 0.02) {
			const dur = clipEnd - cursor;
			segments.push({
				assetId: clip.assetId,
				filePath,
				sourceStartSec: cursor,
				sourceEndSec: clipEnd,
				virtualStartSec: virtualCursor,
				virtualEndSec: virtualCursor + dur,
			});
			virtualCursor += dur;
		}
	}

	return segments;
}

/**
 * Maps asset transcript segments onto the edited virtual timeline so the AI
 * knows the exact timestamps of every spoken line in `input/base-cut.mp4`.
 */
function buildVirtualTranscript(
	document: AxcutDocument,
	keptSegments: KeptMediaSegment[],
): Array<{ startSec: number; endSec: number; text: string }> {
	const result: Array<{ startSec: number; endSec: number; text: string }> = [];
	const transcriptsByAsset = new Map(document.transcripts.map((t) => [t.assetId, t.segments]));

	for (const seg of keptSegments) {
		const transcript = transcriptsByAsset.get(seg.assetId) ?? [];
		for (const item of transcript) {
			if (!item.text?.trim()) continue;
			const overlapStart = Math.max(seg.sourceStartSec, item.startSec);
			const overlapEnd = Math.min(seg.sourceEndSec, item.endSec);
			if (overlapEnd <= overlapStart) continue;
			const vStart = seg.virtualStartSec + (overlapStart - seg.sourceStartSec);
			const vEnd = seg.virtualStartSec + (overlapEnd - seg.sourceStartSec);
			result.push({
				startSec: Number(vStart.toFixed(3)),
				endSec: Number(vEnd.toFixed(3)),
				text: item.text.trim(),
			});
		}
	}
	return result;
}

/**
 * Resolves a working `ffmpeg` binary across bundled native dirs, env vars,
 * Homebrew / system paths, PATH, and vendored dev binaries.
 */
export function resolveVfxFfmpeg(): string | null {
	const bundled = resolveFfmpeg();
	if (bundled) return bundled;

	const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
	const sep = process.platform === "win32" ? ";" : ":";
	const pathEntries = (process.env.PATH ?? "")
		.split(sep)
		.map((dir) => dir.trim())
		.filter(Boolean)
		.map((dir) => path.join(dir, exe));

	const candidates = [
		process.env.FFMPEG_PATH?.trim(),
		process.env.OPENSCREEN_FFMPEG_PATH?.trim(),
		...(process.platform === "win32"
			? []
			: ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]),
		...pathEntries,
	].filter((p): p is string => Boolean(p));

	for (const candidate of candidates) {
		if (isExecutableFile(candidate)) return candidate;
		try {
			if (existsSync(candidate) && statSync(candidate).isFile() && process.platform === "win32") {
				return candidate;
			}
		} catch {
			// continue
		}
	}

	// Fallback: check vendored thirdparty ffmpeg under crates/thirdparty in dev checkouts
	try {
		const thirdparty = path.join(process.cwd(), "crates", "thirdparty");
		if (existsSync(thirdparty)) {
			// Check standard macos/win64 vendored folders
			const knownDirs = ["ffmpeg-n8.1.2-macos64-lgpl-shared", "ffmpeg-n8.1.2-win64-lgpl-shared"];
			for (const dir of knownDirs) {
				const bin = path.join(thirdparty, dir, "bin", exe);
				if (isExecutableFile(bin)) return bin;
			}
		}
	} catch {
		// ignore
	}
	void fsConstants;
	return null;
}

async function resolveFfprobeBinary(ffmpegPath: string): Promise<string | null> {
	const dir = path.dirname(ffmpegPath);
	const exe = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
	const candidates = [
		path.join(dir, exe),
		"/opt/homebrew/bin/ffprobe",
		"/usr/local/bin/ffprobe",
		"/usr/bin/ffprobe",
	];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			return candidate;
		} catch {
			// continue
		}
	}
	return null;
}

async function probeVideoFile(ffmpegPath: string, filePath: string): Promise<VideoProbeInfo> {
	const ffprobe = await resolveFfprobeBinary(ffmpegPath);
	if (ffprobe) {
		try {
			const { stdout } = await execFileAsync(
				ffprobe,
				[
					"-v",
					"error",
					"-show_entries",
					"format=duration:stream=codec_type,width,height,r_frame_rate",
					"-of",
					"json",
					filePath,
				],
				{ timeout: 15_000 },
			);
			const parsed = JSON.parse(stdout) as {
				format?: { duration?: string };
				streams?: Array<{
					codec_type?: string;
					width?: number;
					height?: number;
					r_frame_rate?: string;
				}>;
			};
			const streams = parsed.streams ?? [];
			const videoStream = streams.find((s) => s.codec_type === "video");
			const hasAudio = streams.some((s) => s.codec_type === "audio");
			let fps = 30;
			if (videoStream?.r_frame_rate) {
				const [num, den] = videoStream.r_frame_rate.split("/").map(Number);
				if (num && den && den > 0) {
					fps = Math.round((num / den) * 100) / 100;
				}
			}
			const durationSec = Number.parseFloat(parsed.format?.duration ?? "0") || 0;
			return {
				durationSec,
				width: videoStream?.width ?? 1920,
				height: videoStream?.height ?? 1080,
				fps: fps > 0 && fps <= 240 ? fps : 30,
				hasAudio,
			};
		} catch {
			// Fall back to defaults below
		}
	}
	return { durationSec: 0, width: 1920, height: 1080, fps: 30, hasAudio: true };
}

async function runFfmpegCommand(ffmpegPath: string, args: string[]): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-4000);
		});
		child.on("error", (err) => reject(err));
		child.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
		});
	});
}

/**
 * Builds the director-level prompt that gives Antigravity / Codex complete
 * creative & technical authority over the packaging workspace while enforcing
 * strict non-destructive isolation from `input/`.
 */
export function buildVfxDirectorPrompt(args: {
	workspaceDir: string;
	userPrompt: string;
	baseCut: VfxBaseCutInfo;
	hasExistingOutput: boolean;
	isContinuation: boolean;
	freeformMode?: boolean;
	recentHistory?: Array<{ role: "user" | "assistant"; content: string }>;
}): string {
	const {
		workspaceDir,
		userPrompt,
		baseCut,
		hasExistingOutput,
		isContinuation,
		freeformMode,
		recentHistory,
	} = args;

	if (isContinuation) {
		const historyBlock =
			recentHistory && recentHistory.length > 0
				? [
						"",
						"Recent edits context (compact):",
						...recentHistory.slice(-4).map((m) => {
							const who = m.role === "user" ? "User" : "Assistant";
							const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 260);
							return `- ${who}: ${snippet}`;
						}),
					].join("\n")
				: "";

		return [
			"FAST SURGICAL EDIT on an existing real-time VFX scene in ZakiStudio.",
			`Workspace: ${workspaceDir}`,
			`- Target file: \`output/scene.html\` (video is ${baseCut.width}x${baseCut.height}, ${baseCut.durationSec.toFixed(2)}s).`,
			"- `input/` is strictly READ-ONLY (never modify `input/base-cut.mp4`).",
			"- **BE FAST & SURGICAL**:",
			"  1. Do NOT re-analyze `input/base-cut.mp4`, do NOT run `ffmpeg` frame extraction, and do NOT rewrite unaffected sections of `output/scene.html`.",
			"  2. Make the smallest targeted edit directly to `output/scene.html` that satisfies the user's request. Never re-encode the video with FFmpeg.",
			"  3. Skip `node input/snap.mjs` for simple text/color/timing tweaks; only if you made a major layout or new visual effect change, capture at most 1–2 timestamps right at the changed region via `node input/snap.mjs <t1>`.",
			historyBlock,
			"",
			`User's requested change:\n${userPrompt}`,
			"",
			"Reply concisely in the user's language summarizing only what changed.",
		]
			.filter(Boolean)
			.join("\n");
	}

	// Pure Freeform Mode: ZERO aesthetic or style instructions — purely objective
	// technical contract so the AI's own native taste and creativity shine freely.
	if (freeformMode) {
		const brief = userPrompt.trim() || "请直接对这条视频进行特效包装。";
		return [
			`Workspace root: ${workspaceDir}`,
			"",
			"## Files (Technical Contract Only)",
			`- \`input/base-cut.mp4\` (STRICTLY READ-ONLY): finished edited video (${baseCut.width}x${baseCut.height}, ${baseCut.fps}fps, ${baseCut.durationSec.toFixed(2)}s, audio=${baseCut.hasAudio ? "yes" : "no"}).`,
			"- `input/transcript.json` (read-only): timestamped transcript aligned to `input/base-cut.mp4`.",
			"- `input/project-context.json` (read-only): project metadata.",
			"- `input/scene-runtime.js` (read-only): ZakiStudio runtime helper (`window.ZakiVFX.onFrame((t, duration, ctx) => ...)`).",
			"- `input/snap.mjs` (read-only): run `node input/snap.mjs <t1> <t2> ...` to render real composited PNG snapshots of `output/scene.html` over `input/base-cut.mp4` into `work/preview-snaps/`.",
			"- `work/`: your scratch directory (you may extract keyframes from `input/base-cut.mp4` with `ffmpeg` to inspect the footage).",
			'- `output/scene.html`: YOUR DELIVERABLE — a full-viewport (`100vw x 100vh`) real-time HTML/CSS/SVG/Canvas/WebGL page containing `<video id="base-video"></video>` and `<script src="../input/scene-runtime.js"></script>`, driving all visual state deterministically from `t` inside `ZakiVFX.onFrame((t, duration, ctx) => ...)`. Do NOT re-encode the full video with FFmpeg.',
			hasExistingOutput
				? "  (An earlier `output/scene.html` exists; iterate or replace as you see fit.)"
				: "",
			"",
			"You have complete creative freedom — no style templates or aesthetic restrictions are imposed. Inspect the footage if helpful, build `output/scene.html`, then optionally run `node input/snap.mjs` on 2–4 key timestamps and inspect the JPGs with `view_file` to verify visually before summarizing.",
			"",
			"## User Request",
			brief,
		]
			.filter(Boolean)
			.join("\n");
	}

	return [
		"You are an elite Video VFX & Post-Production Director operating inside ZakiStudio's Real-Time Packaging Workspace.",
		`Workspace root: ${workspaceDir}`,
		"",
		"## Workspace Contract",
		`1. \`input/base-cut.mp4\` (STRICTLY READ-ONLY): finished edited video (${baseCut.width}x${baseCut.height}, ${baseCut.fps}fps, ${baseCut.durationSec.toFixed(2)}s, audio=${baseCut.hasAudio ? "yes" : "no"}). Never modify anything inside \`input/\`.`,
		"2. `input/transcript.json` & `input/project-context.json`: virtual-timeline transcript & metadata.",
		"3. `input/scene-runtime.js`: ZakiStudio real-time runtime (`ZakiVFX.onFrame((t, duration, ctx) => ...)`, `ctx.ease`, `ctx.sfx`).",
		"4. `input/snap.mjs`: run `node input/snap.mjs <t1> <t2> ...` to capture real composited PNG frames of `output/scene.html` over `input/base-cut.mp4` into `work/preview-snaps/`.",
		"5. `output/scene.html`: YOUR REQUIRED REAL-TIME DELIVERABLE (zero FFmpeg full-video re-encoding — DO NOT re-encode the full video with FFmpeg).",
		hasExistingOutput
			? "   (An earlier `output/scene.html` exists; inspect it to iterate or rebuild.)"
			: "",
		"",
		"## First-Principles Craft & Visual Self-Verification",
		"- **Inspect the footage first**: extract a few keyframes from `input/base-cut.mp4` into `work/` and inspect them with `view_file` so your palette, framing, and placements genuinely belong to the footage.",
		"- **Real post-production craft (anti-slop)**: avoid generic neon-bordered web cards, fake `REC` HUD clutter, or bulky boxes covering the subject. Favor restraint, breathing room, native palette harmony, mask reveals, subtle camera-graphic coupling, and crisp typography.",
		'- **Deterministic real-time rendering**: include `<video id="base-video"></video>` and `<script src="../input/scene-runtime.js"></script>` in `output/scene.html`, and compute ALL visual state purely from `t` inside `ZakiVFX.onFrame((t, duration, ctx) => ...)` so scrubbing and frame-by-frame export match identically.',
		"- **Fast visual self-check**: after writing `output/scene.html`, run `node input/snap.mjs <2–4 key timestamps>` and inspect those JPGs with `view_file`. Fix any obvious clipping or alignment flaw, then finish concisely.",
		"",
		"## User's Packaging Brief",
		userPrompt,
		"",
		"When finished, summarize concisely (in the user's language) what you crafted and confirm `output/scene.html` is ready for instant real-time preview.",
	]
		.filter(Boolean)
		.join("\n");
}

function deriveSessionTitle(messages: VfxChatMessage[]): string {
	const firstUser = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
	if (!firstUser) return "未命名对话";
	const compact = firstUser.content.replace(/\s+/g, " ").trim();
	return compact.length > 28 ? `${compact.slice(0, 28)}…` : compact;
}

function syncActiveSession(persisted: PersistedVfxState): void {
	if (persisted.messages.length === 0) return;
	const now = new Date().toISOString();
	const title = deriveSessionTitle(persisted.messages);
	const existingIdx = persisted.activeSessionId
		? persisted.sessions.findIndex((s) => s.id === persisted.activeSessionId)
		: -1;

	if (existingIdx >= 0) {
		const updated: VfxChatSession = {
			...persisted.sessions[existingIdx],
			title,
			updatedAt: now,
			messages: [...persisted.messages],
			conversationId: persisted.conversationId,
		};
		persisted.sessions.splice(existingIdx, 1);
		persisted.sessions.unshift(updated);
	} else {
		const id =
			persisted.activeSessionId ||
			`sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		persisted.activeSessionId = id;
		persisted.sessions.unshift({
			id,
			title,
			createdAt: persisted.messages[0]?.createdAt ?? now,
			updatedAt: now,
			messages: [...persisted.messages],
			conversationId: persisted.conversationId,
		});
	}
}

function defaultState(projectId: string): PersistedVfxState {
	return {
		projectId,
		baseCut: null,
		versions: [],
		activeVersionId: null,
		messages: [],
		conversationId: null,
		sessions: [],
		activeSessionId: null,
		engine: "antigravity-cli",
		model: "gemini-4-neon-medium",
	};
}

export class VfxPackagingService {
	private readonly rootDir: string;
	private readonly activeRuns = new Map<string, AbortController>();
	private readonly activeExports = new Map<string, AbortController>();
	private readonly snapshotServer = new VfxSnapshotServer();

	constructor(userDataPath: string) {
		this.rootDir = path.join(userDataPath, "vfx-packaging");
	}

	getWorkspaceDir(projectId: string): string {
		const safeId = projectId.replace(/[^a-zA-Z0-9._-]/g, "_");
		return path.join(this.rootDir, safeId);
	}

	private stateFilePath(projectId: string): string {
		return path.join(this.getWorkspaceDir(projectId), "state.json");
	}

	private async ensureWorkspaceDirs(projectId: string): Promise<string> {
		const dir = this.getWorkspaceDir(projectId);
		await fs.mkdir(path.join(dir, "input"), { recursive: true });
		await fs.mkdir(path.join(dir, "work"), { recursive: true });
		await fs.mkdir(path.join(dir, "output"), { recursive: true });
		await fs.mkdir(path.join(dir, "versions"), { recursive: true });
		return dir;
	}

	private async loadPersistedState(projectId: string): Promise<PersistedVfxState> {
		try {
			const raw = await fs.readFile(this.stateFilePath(projectId), "utf8");
			const parsed = JSON.parse(raw) as Partial<PersistedVfxState>;
			const fallback = defaultState(projectId);
			const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
			const conversationId = parsed.conversationId ?? null;
			const rawSessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
			let activeSessionId =
				typeof parsed.activeSessionId === "string" ? parsed.activeSessionId : null;
			const sessions: VfxChatSession[] = rawSessions.filter(
				(s): s is VfxChatSession =>
					Boolean(s) && typeof s.id === "string" && Array.isArray(s.messages),
			);
			// Auto-migrate existing single-session state.json without losing messages
			if (sessions.length === 0 && messages.length > 0) {
				const legacyId = "sess-initial";
				sessions.push({
					id: legacyId,
					title: deriveSessionTitle(messages),
					createdAt: messages[0]?.createdAt ?? new Date().toISOString(),
					updatedAt: messages.at(-1)?.createdAt ?? new Date().toISOString(),
					messages: [...messages],
					conversationId,
				});
				activeSessionId = legacyId;
			}
			return {
				projectId,
				baseCut: parsed.baseCut ?? null,
				versions: Array.isArray(parsed.versions)
					? parsed.versions.map((v) => ({
							...v,
							kind: v.kind === "scene" ? "scene" : "video",
						}))
					: [],
				activeVersionId: parsed.activeVersionId ?? null,
				messages,
				conversationId,
				sessions,
				activeSessionId,
				engine:
					parsed.engine === "codex-cli" || parsed.engine === "antigravity-cli"
						? parsed.engine
						: fallback.engine,
				model: typeof parsed.model === "string" ? parsed.model : fallback.model,
			};
		} catch {
			return defaultState(projectId);
		}
	}

	private async savePersistedState(projectId: string, state: PersistedVfxState): Promise<void> {
		await this.ensureWorkspaceDirs(projectId);
		await fs.writeFile(this.stateFilePath(projectId), JSON.stringify(state, null, 2), "utf8");
	}

	async getState(projectId: string, document: AxcutDocument): Promise<VfxProjectState> {
		const workspaceDir = this.getWorkspaceDir(projectId);
		const persisted = await this.loadPersistedState(projectId);
		const currentEditFingerprint = computeEditFingerprint(document);

		// Verify base-cut file still exists on disk
		let baseCut = persisted.baseCut;
		if (baseCut) {
			try {
				await fs.access(baseCut.filePath);
			} catch {
				baseCut = null;
			}
		}

		// Filter out any archived versions whose MP4 was manually deleted
		const survivingVersions: VfxPackagedVersion[] = [];
		for (const version of persisted.versions) {
			try {
				await fs.access(version.filePath);
				survivingVersions.push(version);
			} catch {
				// skip missing file
			}
		}

		const activeVersionId = survivingVersions.some((v) => v.id === persisted.activeVersionId)
			? persisted.activeVersionId
			: (survivingVersions.at(-1)?.id ?? null);

		const baseCutStale = !baseCut || baseCut.editFingerprint !== currentEditFingerprint;

		return {
			projectId,
			workspaceDir,
			baseCut,
			baseCutStale,
			currentEditFingerprint,
			versions: survivingVersions,
			activeVersionId,
			messages: persisted.messages,
			conversationId: persisted.conversationId,
			sessions: persisted.sessions.map((s) => ({
				id: s.id,
				title: s.title,
				createdAt: s.createdAt,
				updatedAt: s.updatedAt,
				messageCount: s.messages.length,
			})),
			activeSessionId: persisted.activeSessionId,
			engine: persisted.engine,
			model: persisted.model,
			running: this.activeRuns.has(projectId),
		};
	}

	/**
	 * Bakes the current edited timeline (clips + trims) into the read-only
	 * `input/base-cut.mp4` master inside the packaging workspace.
	 * NEVER modifies the project document or source assets.
	 */
	async prepareBaseCut(
		projectId: string,
		document: AxcutDocument,
		options: { force?: boolean; sink?: VfxEventSink } = {},
	): Promise<VfxBaseCutInfo> {
		const workspaceDir = await this.ensureWorkspaceDirs(projectId);
		const persisted = await this.loadPersistedState(projectId);
		const editFingerprint = computeEditFingerprint(document);
		const baseCutPath = path.join(workspaceDir, "input", "base-cut.mp4");

		// Always keep the read-only real-time scene runtime up to date.
		await ensureSceneRuntimeFile(workspaceDir);

		if (
			!options.force &&
			persisted.baseCut &&
			persisted.baseCut.editFingerprint === editFingerprint
		) {
			try {
				await fs.access(baseCutPath);
				return persisted.baseCut;
			} catch {
				// File missing; re-bake below.
			}
		}

		const keptSegments = computeKeptSegments(document);
		if (keptSegments.length === 0) {
			throw new Error("时间轴上没有可包装的视频片段，请先完成基础剪辑。");
		}

		const ffmpegPath = resolveVfxFfmpeg();
		if (!ffmpegPath) {
			throw new Error("未找到 FFmpeg，无法生成剪辑母带。请检查 FFmpeg 安装。");
		}

		options.sink?.stage?.("baking", "正在锁定并生成只读剪辑母带 (base-cut.mp4)…");

		const tempOutPath = path.join(workspaceDir, "input", `base-cut.tmp.${Date.now()}.mp4`);
		const firstProbe = await probeVideoFile(ffmpegPath, keptSegments[0].filePath);
		const targetW = firstProbe.width || 1920;
		const targetH = firstProbe.height || 1080;

		// Probe each distinct input file for audio presence
		const uniqueFiles = Array.from(new Set(keptSegments.map((s) => s.filePath)));
		const fileIndexMap = new Map<string, number>();
		const fileHasAudio = new Map<string, boolean>();
		for (let i = 0; i < uniqueFiles.length; i += 1) {
			fileIndexMap.set(uniqueFiles[i], i);
			const info = await probeVideoFile(ffmpegPath, uniqueFiles[i]);
			fileHasAudio.set(uniqueFiles[i], info.hasAudio);
		}

		const anyAudio = Array.from(fileHasAudio.values()).some(Boolean);
		const isSingleUntrimmedFullFile =
			keptSegments.length === 1 &&
			keptSegments[0].sourceStartSec <= 0.05 &&
			firstProbe.durationSec > 0 &&
			Math.abs(keptSegments[0].sourceEndSec - firstProbe.durationSec) <= 0.15 &&
			keptSegments[0].filePath.toLowerCase().endsWith(".mp4");

		try {
			if (isSingleUntrimmedFullFile) {
				// Fast lossless copy for single untrimmed MP4 cut
				await runFfmpegCommand(ffmpegPath, [
					"-y",
					"-i",
					keptSegments[0].filePath,
					"-c",
					"copy",
					"-movflags",
					"+faststart",
					tempOutPath,
				]);
			} else {
				const ffArgs: string[] = ["-y"];
				for (const file of uniqueFiles) {
					ffArgs.push("-i", file);
				}

				const filterParts: string[] = [];
				const concatInputs: string[] = [];

				for (let idx = 0; idx < keptSegments.length; idx += 1) {
					const seg = keptSegments[idx];
					const inIdx = fileIndexMap.get(seg.filePath) ?? 0;
					const hasAudio = fileHasAudio.get(seg.filePath) ?? false;
					const start = seg.sourceStartSec.toFixed(4);
					const end = seg.sourceEndSec.toFixed(4);
					const dur = Math.max(0.05, seg.sourceEndSec - seg.sourceStartSec).toFixed(4);

					filterParts.push(
						`[${inIdx}:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS,scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[v${idx}]`,
					);
					if (anyAudio) {
						if (hasAudio) {
							filterParts.push(
								`[${inIdx}:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo[a${idx}]`,
							);
						} else {
							filterParts.push(
								`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${dur}[a${idx}]`,
							);
						}
						concatInputs.push(`[v${idx}][a${idx}]`);
					} else {
						concatInputs.push(`[v${idx}]`);
					}
				}

				if (anyAudio) {
					filterParts.push(
						`${concatInputs.join("")}concat=n=${keptSegments.length}:v=1:a=1[outv][outa]`,
					);
				} else {
					filterParts.push(`${concatInputs.join("")}concat=n=${keptSegments.length}:v=1:a=0[outv]`);
				}

				ffArgs.push("-filter_complex", filterParts.join(";"), "-map", "[outv]");
				if (anyAudio) {
					ffArgs.push("-map", "[outa]");
				}
				ffArgs.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p");
				if (anyAudio) {
					ffArgs.push("-c:a", "aac", "-b:a", "192k");
				}
				ffArgs.push("-movflags", "+faststart", tempOutPath);

				await runFfmpegCommand(ffmpegPath, ffArgs);
			}

			await fs.rename(tempOutPath, baseCutPath);
		} catch (err) {
			await fs.rm(tempOutPath, { force: true }).catch(() => {
				// Best-effort cleanup of temp output
			});
			throw err;
		}

		const finalProbe = await probeVideoFile(ffmpegPath, baseCutPath);
		const stat = await fs.stat(baseCutPath);
		const virtualTranscript = buildVirtualTranscript(document, keptSegments);

		const baseCut: VfxBaseCutInfo = {
			filePath: baseCutPath,
			editFingerprint,
			bakedAt: new Date().toISOString(),
			durationSec: finalProbe.durationSec || keptSegments.at(-1)?.virtualEndSec || 0,
			width: finalProbe.width,
			height: finalProbe.height,
			fps: finalProbe.fps,
			hasAudio: finalProbe.hasAudio,
			fileSizeBytes: stat.size,
		};

		// Write read-only reference files for the AI director
		await fs.writeFile(
			path.join(workspaceDir, "input", "transcript.json"),
			JSON.stringify(virtualTranscript, null, 2),
			"utf8",
		);
		await fs.writeFile(
			path.join(workspaceDir, "input", "project-context.json"),
			JSON.stringify(
				{
					projectTitle: document.project.title,
					baseCut,
					segmentCount: keptSegments.length,
					annotations: document.annotations.map((a) => ({
						startSec: a.startMs / 1000,
						endSec: a.endMs / 1000,
						content: a.content,
						type: a.type,
					})),
				},
				null,
				2,
			),
			"utf8",
		);

		persisted.baseCut = baseCut;
		await this.savePersistedState(projectId, persisted);
		return baseCut;
	}

	/**
	 * Executes an autonomous AI VFX Packaging turn via Antigravity (`agy`) or
	 * Codex (`codex`) with full creative/technical authority inside the isolated
	 * packaging workspace.
	 */
	async runPackagingTurn(args: {
		projectId: string;
		document: AxcutDocument;
		prompt: string;
		engine: VfxEngineId;
		model?: string;
		executablePath?: string;
		reasoningEffort?: string;
		newConversation?: boolean;
		freeformMode?: boolean;
		sink?: VfxEventSink;
	}): Promise<{
		success: boolean;
		state: VfxProjectState;
		version?: VfxPackagedVersion;
		error?: string;
	}> {
		const { projectId, document, prompt, engine, sink } = args;
		if (this.activeRuns.has(projectId)) {
			return {
				success: false,
				state: await this.getState(projectId, document),
				error: "当前项目已有 AI 特效包装任务正在运行，请等待完成或先中止。",
			};
		}

		const abortController = new AbortController();
		this.activeRuns.set(projectId, abortController);
		const startedAt = Date.now();

		try {
			const workspaceDir = await this.ensureWorkspaceDirs(projectId);
			const baseCut = await this.prepareBaseCut(projectId, document, { sink });
			const persisted = await this.loadPersistedState(projectId);

			// Start local loopback snapshot server so the AI can visually inspect
			// real composited frames of `output/scene.html` via `node input/snap.mjs`.
			try {
				this.snapshotServer.registerWorkspace(workspaceDir, {
					workspaceDir,
					width: baseCut.width,
					height: baseCut.height,
					durationSec: baseCut.durationSec,
				});
				const snapInfo = await this.snapshotServer.ensureStarted();
				await ensureSnapHelperFile(workspaceDir, snapInfo.endpoint, snapInfo.token);
			} catch {
				// Non-fatal if loopback binding is unavailable
			}

			const effectiveModel =
				args.model?.trim() ||
				persisted.model ||
				(engine === "antigravity-cli" ? "gemini-4-neon-medium" : "");

			const hasMatchingEditVersion = persisted.versions.some(
				(v) => v.editFingerprint === baseCut.editFingerprint,
			);

			if (args.newConversation || !hasMatchingEditVersion) {
				persisted.conversationId = null;
			}

			const userMsg: VfxChatMessage = {
				id: randomUUID(),
				role: "user",
				content: prompt,
				createdAt: new Date().toISOString(),
				engine,
				model: effectiveModel,
			};
			persisted.messages.push(userMsg);
			persisted.engine = engine;
			persisted.model = effectiveModel;
			syncActiveSession(persisted);
			await this.savePersistedState(projectId, persisted);

			const outputScenePath = path.join(workspaceDir, "output", "scene.html");
			const outputVideoPath = path.join(workspaceDir, "output", "packaged.mp4");
			let prevSceneMtime = 0;
			let prevVideoMtime = 0;
			try {
				prevSceneMtime = (await fs.stat(outputScenePath)).mtimeMs;
			} catch {
				prevSceneMtime = 0;
			}
			try {
				prevVideoMtime = (await fs.stat(outputVideoPath)).mtimeMs;
			} catch {
				prevVideoMtime = 0;
			}

			// Treat any follow-up turn once `output/scene.html` exists as a fast surgical edit
			// across BOTH Antigravity and Codex — ONLY when the existing output belongs to the
			// SAME editFingerprint. If the user swapped videos or re-edited the timeline, force
			// a fresh full-video packaging pass so old VFX never bleed onto the new footage.
			const priorMessages = persisted.messages.slice(0, -1).map((m) => ({
				role: m.role,
				content: m.content,
			}));
			const isContinuation =
				hasMatchingEditVersion &&
				prevSceneMtime > 0 &&
				priorMessages.length > 0 &&
				!args.newConversation;
			const directorPrompt = buildVfxDirectorPrompt({
				workspaceDir,
				userPrompt: prompt,
				baseCut,
				hasExistingOutput: hasMatchingEditVersion && (prevSceneMtime > 0 || prevVideoMtime > 0),
				isContinuation,
				freeformMode: args.freeformMode,
				recentHistory: isContinuation ? priorMessages : undefined,
			});

			sink?.stage?.(
				"running",
				engine === "antigravity-cli"
					? `Antigravity (${effectiveModel || "default"}) 正在全权制作特效包装…`
					: `Codex (${effectiveModel || "default"}) 正在全权制作特效包装…`,
			);

			let thinkingAcc = "";
			const toolCalls: VfxToolLogEntry[] = [];

			const trackedSink: VfxEventSink = {
				text: (delta) => sink?.text?.(delta),
				thinking: (delta) => {
					thinkingAcc += delta;
					sink?.thinking?.(delta);
				},
				toolStart: (name, toolArgs) => sink?.toolStart?.(name, toolArgs),
				toolEnd: (name, ok, summary) => {
					toolCalls.push({ name, ok, summary });
					sink?.toolEnd?.(name, ok, summary);
				},
				error: (msg) => sink?.error?.(msg),
			};

			let turnOk = false;
			let turnText = "";
			let turnError: string | undefined;
			let nextConversationId = persisted.conversationId;

			if (abortController.signal.aborted) {
				return {
					success: false,
					state: await this.getState(projectId, document),
					error: "Cancelled by user",
				};
			}

			if (engine === "antigravity-cli") {
				const res = await runAntigravityTurn({
					prompt: directorPrompt,
					cwd: workspaceDir,
					addDirs: [workspaceDir],
					model: effectiveModel || undefined,
					executablePath: args.executablePath,
					reasoningEffort: args.reasoningEffort,
					// Start a fresh lightweight context per surgical edit so we don't carry
					// 10+ heavy historical screenshots & full-file rewrites across every turn.
					conversationId: undefined,
					dangerouslySkipPermissions: true,
					timeoutMs: 15 * 60 * 1000,
					signal: abortController.signal,
					sink: trackedSink,
				});
				turnOk = res.ok;
				turnText = res.text;
				turnError = res.error;
				if (res.conversationId) {
					nextConversationId = res.conversationId;
				}
			} else {
				const res = await this.runCodexWorkspaceTurn({
					workspaceDir,
					prompt: directorPrompt,
					model: effectiveModel || undefined,
					reasoningEffort: args.reasoningEffort,
					executablePath: args.executablePath,
					signal: abortController.signal,
					sink: trackedSink,
				});
				turnOk = res.ok;
				turnText = res.text;
				turnError = res.error;
			}

			// Prefer instant real-time `output/scene.html`; fall back to pre-rendered `output/packaged.mp4`.
			let createdVersion: VfxPackagedVersion | undefined;
			let sceneArchived = false;
			try {
				const sceneStat = await fs.stat(outputScenePath);
				if (
					sceneStat.size > 64 &&
					(sceneStat.mtimeMs > prevSceneMtime || persisted.versions.length === 0)
				) {
					sink?.stage?.("archiving", "正在归档实时特效场景…");
					const versionNum = persisted.versions.length + 1;
					const versionId = `v${versionNum}-${Date.now().toString(36)}`;
					const versionDir = path.join(workspaceDir, "versions", versionId);
					await fs.mkdir(versionDir, { recursive: true });
					await fs.cp(path.join(workspaceDir, "output"), versionDir, {
						recursive: true,
						filter: (src) => !src.endsWith("packaged.mp4"),
					});

					// Normalize runtime script path for `versions/<id>/scene.html` (2 levels below workspace root)
					const archivedScenePath = path.join(versionDir, "scene.html");
					let html = await fs.readFile(archivedScenePath, "utf8");
					html = html.replace(
						/(["'])\.\.\/input\/scene-runtime\.js\1/g,
						"$1../../input/scene-runtime.js$1",
					);
					if (!html.includes("scene-runtime.js")) {
						const injectTag = '<script src="../../input/scene-runtime.js"></script>';
						html = /<\/head>/i.test(html)
							? html.replace(/<\/head>/i, `${injectTag}\n</head>`)
							: `${injectTag}\n${html}`;
					}
					await fs.writeFile(archivedScenePath, html, "utf8");

					createdVersion = {
						id: versionId,
						label: `v${versionNum}`,
						kind: "scene",
						filePath: archivedScenePath,
						createdAt: new Date().toISOString(),
						prompt,
						summary: turnText.slice(0, 280),
						engine,
						model: effectiveModel || engine,
						editFingerprint: baseCut.editFingerprint,
						conversationId: nextConversationId,
						durationSec: baseCut.durationSec,
						fileSizeBytes: Buffer.byteLength(html, "utf8"),
					};
					persisted.versions.push(createdVersion);
					persisted.activeVersionId = createdVersion.id;
					sceneArchived = true;
				}
			} catch {
				// No scene.html produced in this turn
			}

			if (!sceneArchived) {
				try {
					const outStat = await fs.stat(outputVideoPath);
					if (
						outStat.size > 1024 &&
						(outStat.mtimeMs > prevVideoMtime || persisted.versions.length === 0)
					) {
						sink?.stage?.("archiving", "正在归档特效视频版本…");
						const versionNum = persisted.versions.length + 1;
						const versionId = `v${versionNum}-${Date.now().toString(36)}`;
						const archivedPath = path.join(workspaceDir, "versions", `${versionId}.mp4`);
						await fs.copyFile(outputVideoPath, archivedPath);

						const ffmpegPath = resolveVfxFfmpeg();
						const probe = ffmpegPath
							? await probeVideoFile(ffmpegPath, archivedPath)
							: {
									durationSec: baseCut.durationSec,
									width: baseCut.width,
									height: baseCut.height,
									fps: baseCut.fps,
									hasAudio: baseCut.hasAudio,
								};

						createdVersion = {
							id: versionId,
							label: `v${versionNum}`,
							kind: "video",
							filePath: archivedPath,
							createdAt: new Date().toISOString(),
							prompt,
							summary: turnText.slice(0, 280),
							engine,
							model: effectiveModel || engine,
							editFingerprint: baseCut.editFingerprint,
							conversationId: nextConversationId,
							durationSec: probe.durationSec || baseCut.durationSec,
							fileSizeBytes: outStat.size,
						};
						persisted.versions.push(createdVersion);
						persisted.activeVersionId = createdVersion.id;
					}
				} catch {
					// No packaged.mp4 produced in this turn
				}
			}

			persisted.conversationId = nextConversationId;
			const assistantMsg: VfxChatMessage = {
				id: randomUUID(),
				role: "assistant",
				content:
					turnText ||
					(turnOk
						? createdVersion
							? `已完成特效包装并生成版本 ${createdVersion.label}。`
							: "已完成本轮处理。"
						: turnError || "AI 特效包装任务未能完成。"),
				createdAt: new Date().toISOString(),
				engine,
				model: effectiveModel,
				thinking: thinkingAcc.trim() || undefined,
				toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
				versionId: createdVersion?.id,
				durationMs: Date.now() - startedAt,
				error: turnOk ? undefined : turnError,
			};
			persisted.messages.push(assistantMsg);
			syncActiveSession(persisted);
			await this.savePersistedState(projectId, persisted);

			sink?.stage?.("done", createdVersion ? `已生成 ${createdVersion.label}` : "完成");

			return {
				success: turnOk,
				state: await this.getState(projectId, document),
				version: createdVersion,
				error: turnOk ? undefined : turnError,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			sink?.error?.(message);
			return {
				success: false,
				state: await this.getState(projectId, document),
				error: message,
			};
		} finally {
			this.activeRuns.delete(projectId);
		}
	}

	/**
	 * Executes Codex CLI directly inside the isolated packaging workspace when
	 * the user chooses `codex-cli` as their VFX director engine.
	 */
	private async runCodexWorkspaceTurn(args: {
		workspaceDir: string;
		prompt: string;
		model?: string;
		reasoningEffort?: string;
		executablePath?: string;
		signal: AbortSignal;
		sink: VfxEventSink;
	}): Promise<{ ok: boolean; text: string; error?: string }> {
		const codexBin = await findCodexBinary({ customPath: args.executablePath });
		if (!codexBin) {
			return {
				ok: false,
				text: "",
				error: "未找到本地 Codex CLI。请改用 Antigravity CLI 或检查 Codex 安装路径。",
			};
		}

		const cliArgs = [
			"exec",
			"--dangerously-bypass-approvals-and-sandbox",
			"--skip-git-repo-check",
			"-c",
			"mcp_servers={}",
			"-C",
			args.workspaceDir,
		];
		if (args.model?.trim()) {
			cliArgs.push("-m", args.model.trim());
		}
		const effort = args.reasoningEffort?.trim().toLowerCase();
		if (effort && ["none", "minimal", "low", "medium", "high", "xhigh"].includes(effort)) {
			cliArgs.push("-c", `model_reasoning_effort="${effort}"`);
		}
		cliArgs.push(args.prompt);

		const env = buildCodexSpawnEnv(codexBin);

		return new Promise((resolve) => {
			const child = spawn(codexBin, cliArgs, {
				cwd: args.workspaceDir,
				env: env as NodeJS.ProcessEnv,
				stdio: ["ignore", "pipe", "pipe"],
			});

			let stdout = "";
			let stderr = "";
			let settled = false;

			const finish = (res: { ok: boolean; text: string; error?: string }) => {
				if (settled) return;
				settled = true;
				args.signal.removeEventListener("abort", onAbort);
				resolve(res);
			};

			const onAbort = () => {
				try {
					child.kill("SIGTERM");
					setTimeout(() => {
						try {
							if (!child.killed) child.kill("SIGKILL");
						} catch {
							// ignore
						}
					}, 1200).unref();
				} catch {
					// ignore
				}
				finish({ ok: false, text: stdout.trim(), error: "Cancelled by user" });
			};
			if (args.signal.aborted) {
				onAbort();
				return;
			}
			args.signal.addEventListener("abort", onAbort, { once: true });

			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
				args.sink.text?.(chunk);
			});

			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				stderr = (stderr + chunk).slice(-8000);
			});

			child.on("error", (err) => {
				finish({ ok: false, text: stdout.trim(), error: err.message });
			});

			child.on("close", (code) => {
				if (code === 0) {
					finish({ ok: true, text: stdout.trim() });
				} else {
					finish({
						ok: false,
						text: stdout.trim(),
						error: stderr.trim() || `Codex CLI exited with code ${code}`,
					});
				}
			});
		});
	}

	cancelRun(projectId: string): boolean {
		const controller = this.activeRuns.get(projectId);
		if (!controller) return false;
		controller.abort();
		return true;
	}

	cancelExport(projectId: string): boolean {
		const controller = this.activeExports.get(projectId);
		if (!controller) return false;
		controller.abort();
		return true;
	}

	async selectVersion(
		projectId: string,
		document: AxcutDocument,
		versionId: string | null,
	): Promise<VfxProjectState> {
		const persisted = await this.loadPersistedState(projectId);
		persisted.activeVersionId = versionId;
		await this.savePersistedState(projectId, persisted);
		return this.getState(projectId, document);
	}

	async deleteVersion(
		projectId: string,
		document: AxcutDocument,
		versionId: string,
	): Promise<VfxProjectState> {
		const persisted = await this.loadPersistedState(projectId);
		const target = persisted.versions.find((v) => v.id === versionId);
		if (target) {
			const removePath = target.kind === "scene" ? path.dirname(target.filePath) : target.filePath;
			await fs.rm(removePath, { recursive: true, force: true }).catch(() => {
				// Best-effort cleanup of deleted version files
			});
		}
		persisted.versions = persisted.versions.filter((v) => v.id !== versionId);
		if (persisted.activeVersionId === versionId) {
			persisted.activeVersionId = persisted.versions.at(-1)?.id ?? null;
		}
		await this.savePersistedState(projectId, persisted);
		return this.getState(projectId, document);
	}

	async resetSession(projectId: string, document: AxcutDocument): Promise<VfxProjectState> {
		const persisted = await this.loadPersistedState(projectId);
		// Archive current session before starting a fresh conversation so nothing is ever lost
		syncActiveSession(persisted);
		persisted.activeSessionId = null;
		persisted.messages = [];
		persisted.conversationId = null;
		await this.savePersistedState(projectId, persisted);
		return this.getState(projectId, document);
	}

	async selectSession(
		projectId: string,
		document: AxcutDocument,
		sessionId: string,
	): Promise<VfxProjectState> {
		const persisted = await this.loadPersistedState(projectId);
		syncActiveSession(persisted);
		const target = persisted.sessions.find((s) => s.id === sessionId);
		if (target) {
			persisted.activeSessionId = target.id;
			persisted.messages = [...target.messages];
			persisted.conversationId = target.conversationId;
			await this.savePersistedState(projectId, persisted);
		}
		return this.getState(projectId, document);
	}

	async deleteSession(
		projectId: string,
		document: AxcutDocument,
		sessionId: string,
	): Promise<VfxProjectState> {
		const persisted = await this.loadPersistedState(projectId);
		persisted.sessions = persisted.sessions.filter((s) => s.id !== sessionId);
		if (persisted.activeSessionId === sessionId) {
			const fallback = persisted.sessions[0] ?? null;
			persisted.activeSessionId = fallback?.id ?? null;
			persisted.messages = fallback ? [...fallback.messages] : [];
			persisted.conversationId = fallback?.conversationId ?? null;
		}
		await this.savePersistedState(projectId, persisted);
		return this.getState(projectId, document);
	}

	async exportVersionToPath(
		projectId: string,
		versionId: string | null,
		destinationPath: string,
		sink?: VfxEventSink,
	): Promise<{ success: boolean; canceled?: boolean; outputPath?: string; error?: string }> {
		if (this.activeExports.has(projectId)) {
			return { success: false, error: "当前项目正在导出中，请等待或先停止导出。" };
		}

		const persisted = await this.loadPersistedState(projectId);
		const chosen =
			(versionId ? persisted.versions.find((v) => v.id === versionId) : null) ??
			(persisted.activeVersionId
				? persisted.versions.find((v) => v.id === persisted.activeVersionId)
				: null) ??
			persisted.versions.at(-1);

		if (!chosen) {
			return { success: false, error: "当前没有可导出的 AI 特效包装版本。" };
		}

		if (chosen.kind === "video") {
			await fs.copyFile(chosen.filePath, destinationPath);
			return { success: true, outputPath: destinationPath };
		}

		// Real-time scene version: render frame-by-frame to MP4 on demand!
		if (!persisted.baseCut) {
			return { success: false, error: "缺少只读剪辑母带，请先同步剪辑母带后再导出。" };
		}
		const ffmpegPath = resolveVfxFfmpeg();
		if (!ffmpegPath) {
			return { success: false, error: "未找到 FFmpeg，无法导出 MP4。" };
		}

		const exportController = new AbortController();
		this.activeExports.set(projectId, exportController);

		sink?.stage?.("exporting", "正在将实时特效场景逐帧渲染为成片 MP4…");
		try {
			await exportVfxSceneToMp4({
				sceneHtmlPath: chosen.filePath,
				baseCutPath: persisted.baseCut.filePath,
				destinationPath,
				ffmpegPath,
				width: persisted.baseCut.width,
				height: persisted.baseCut.height,
				fps: persisted.baseCut.fps,
				durationSec: persisted.baseCut.durationSec,
				hasAudio: persisted.baseCut.hasAudio,
				signal: exportController.signal,
				onProgress: (p) => {
					sink?.exportProgress?.(p);
					sink?.stage?.(
						"exporting",
						`正在渲染导出 ${p.percent}% (${p.frame}/${p.totalFrames} 帧)…`,
					);
				},
			});
			sink?.stage?.("done", "特效成片导出完成");
			return { success: true, outputPath: destinationPath };
		} catch (error) {
			if (exportController.signal.aborted) {
				sink?.stage?.("done", "已取消导出");
				return { success: false, canceled: true };
			}
			const message = error instanceof Error ? error.message : String(error);
			sink?.error?.(message);
			return { success: false, error: message };
		} finally {
			this.activeExports.delete(projectId);
		}
	}
}
