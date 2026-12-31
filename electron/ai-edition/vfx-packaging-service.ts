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
//      - `work/storyboard.json`   (motion plan and review evidence)
//      - `output/scene.html`      (editable real-time scene and local assets)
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
import {
	extractVfxFeedback,
	resolveVfxIntent,
	type VfxIntent,
} from "../../src/lib/ai-edition/vfxIntent";
import { isExecutableFile, resolveFfmpeg } from "../media/audioPeaks";
import { runAntigravityTurn } from "./antigravity-cli";
import { buildCodexSpawnEnv, findCodexBinary } from "./codex-discovery";
import { prepareVfxAssets } from "./vfx-assets";
import { VfxDraft } from "./vfx-draft";
import {
	buildAacEncodeArgs,
	buildH264EncodeArgs,
	parseFfmpegProbeStderr,
	probeVfxFfmpegCapabilities,
} from "./vfx-ffmpeg-encoder";
import { ensureMetalStageHelperFile } from "./vfx-metal-stage";
import { produceVfxScene } from "./vfx-production";
import {
	captureAnnotatedSceneFrames,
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
	instruction?: string;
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

export interface VfxFrameAnnotation {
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

export type VfxExportFpsPolicy = "source" | "30" | "60";

export interface VfxBaseCutInfo {
	filePath: string;
	editFingerprint: string;
	sourceMediaFingerprint?: string;
	bakedAt: string;
	durationSec: number;
	width: number;
	height: number;
	fps: number;
	/** Exact rational ffprobe frame rate (e.g. "30000/1001", "60000/1001") when available. */
	fpsRational?: string;
	hasAudio: boolean;
	fileSizeBytes: number;
}

export interface VfxPackagedVersion {
	intent?: VfxIntent;
	parentVersionId?: string;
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
	sourceMediaFingerprint?: string;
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

export type VfxEditChangeKind = "none" | "minor_edit" | "new_source";

export interface VfxProjectState {
	projectId: string;
	workspaceDir: string;
	baseCut: VfxBaseCutInfo | null;
	baseCutStale: boolean;
	editChangeKind: VfxEditChangeKind;
	currentEditFingerprint: string;
	currentSourceMediaFingerprint: string;
	versions: VfxPackagedVersion[];
	activeVersionId: string | null;
	messages: VfxChatMessage[];
	conversationId: string | null;
	sessions: VfxChatSessionSummary[];
	historyFeedbackMessages: string[];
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
	fpsRational?: string;
	hasAudio: boolean;
}

/**
 * Computes a deterministic fingerprint of the edited timeline (clips + trims +
 * asset paths). Used to detect if the user returned to Edit mode and changed
 * their cut after baking `base-cut.mp4`.
 */
/**
 * Computes a deterministic fingerprint of ONLY the underlying source media
 * assets currently on the timeline, so we can distinguish "minor edit / caption
 * tweak to the same video" from "swapped in a brand-new video".
 */
export function computeSourceMediaFingerprint(document: AxcutDocument): string {
	const assetPaths = new Map<string, string>();
	for (const asset of document.assets) {
		assetPaths.set(asset.id, asset.originalPath ?? "");
	}
	const uniqueAssets = Array.from(new Set(document.timeline.clips.map((c) => c.assetId)))
		.sort()
		.map((assetId) => ({
			assetId,
			path: assetPaths.get(assetId) ?? "",
		}));
	return createHash("sha256").update(JSON.stringify(uniqueAssets)).digest("hex").slice(0, 16);
}

/**
 * Computes a deterministic fingerprint of the edited timeline (clips, trims,
 * and transcript/caption text) so VFX packaging detects both cut edits and
 * caption proofreading changes without ever modifying the project document.
 */
export function computeEditFingerprint(document: AxcutDocument): string {
	const assetPaths = new Map<string, string>();
	for (const asset of document.assets) {
		assetPaths.set(asset.id, asset.originalPath ?? "");
	}
	const usedAssetIds = new Set(document.timeline.clips.map((c) => c.assetId));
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
		transcripts: document.transcripts
			.filter((t) => usedAssetIds.has(t.assetId))
			.map((t) => ({
				assetId: t.assetId,
				segments: t.segments.map((s) => ({
					start: Math.round(s.startSec * 1000),
					end: Math.round(s.endSec * 1000),
					text: (s.text ?? "").trim(),
				})),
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
		process.resourcesPath
			? path.join(
					process.resourcesPath,
					"electron",
					"native",
					"bin",
					`${process.platform}-${process.arch}`,
					exe,
				)
			: undefined,
		path.join(
			process.cwd(),
			"electron",
			"native",
			"bin",
			`${process.platform}-${process.arch}`,
			exe,
		),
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
			let fpsRational: string | undefined;
			if (videoStream?.r_frame_rate) {
				const rawRate = videoStream.r_frame_rate.trim();
				const [num, den] = rawRate.split("/").map(Number);
				if (num && den && den > 0) {
					const val = num / den;
					if (val > 0 && val <= 240) {
						fps = Math.round(val * 10000) / 10000;
						fpsRational = rawRate;
					}
				}
			}
			const durationSec = Number.parseFloat(parsed.format?.duration ?? "0") || 0;
			return {
				durationSec,
				width: videoStream?.width ?? 1920,
				height: videoStream?.height ?? 1080,
				fps: fps > 0 && fps <= 240 ? fps : 30,
				fpsRational,
				hasAudio,
			};
		} catch {
			// Fall back to ffmpeg stderr probe below
		}
	}
	// Fallback when ffprobe is absent: invoke `ffmpeg -i <file>` and parse stream metadata
	// so NTSC/60fps sources never blindly collapse to 30fps.
	try {
		const stderr = await new Promise<string>((resolve) => {
			const child = spawn(ffmpegPath, ["-hide_banner", "-i", filePath], {
				stdio: ["ignore", "ignore", "pipe"],
			});
			let buf = "";
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				buf += chunk;
			});
			child.on("error", () => resolve(""));
			child.on("close", () => resolve(buf));
		});
		if (stderr) {
			const parsed = parseFfmpegProbeStderr(stderr);
			if (parsed.durationSec > 0 || parsed.width > 0) {
				return parsed;
			}
		}
	} catch {
		// fall back to safe default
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

export { buildVfxDirectorPrompt } from "./vfx-direction";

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
		const target = this.stateFilePath(projectId);
		const temp = target + "." + randomUUID() + ".tmp";
		try {
			await fs.writeFile(temp, JSON.stringify(state, null, 2), { flag: "wx" });
			await fs.rename(temp, target);
		} finally {
			await fs.rm(temp, { force: true }).catch(() => undefined);
		}
	}

	async getState(projectId: string, document: AxcutDocument): Promise<VfxProjectState> {
		const workspaceDir = this.getWorkspaceDir(projectId);
		const persisted = await this.loadPersistedState(projectId);
		const currentEditFingerprint = computeEditFingerprint(document);
		const currentSourceMediaFingerprint = computeSourceMediaFingerprint(document);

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
		let editChangeKind: VfxEditChangeKind = "none";
		if (baseCut && baseCut.editFingerprint !== currentEditFingerprint) {
			editChangeKind =
				baseCut.sourceMediaFingerprint &&
				baseCut.sourceMediaFingerprint !== currentSourceMediaFingerprint
					? "new_source"
					: "minor_edit";
		}

		return {
			projectId,
			workspaceDir,
			baseCut,
			baseCutStale,
			editChangeKind,
			currentEditFingerprint,
			currentSourceMediaFingerprint,
			versions: survivingVersions,
			activeVersionId,
			messages: persisted.messages,
			conversationId: persisted.conversationId,
			historyFeedbackMessages: persisted.sessions
				.filter((session) => session.id !== persisted.activeSessionId)
				.flatMap((session) => session.messages)
				.filter((message) => message.role === "user")
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
				.map(extractVfxFeedback)
				.filter(Boolean)
				.slice(-20),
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
		const sourceMediaFingerprint = computeSourceMediaFingerprint(document);
		const baseCutPath = path.join(workspaceDir, "input", "base-cut.mp4");
		const prevSourceMediaFingerprint = persisted.baseCut?.sourceMediaFingerprint;
		const isNewSourceMedia = Boolean(
			prevSourceMediaFingerprint && prevSourceMediaFingerprint !== sourceMediaFingerprint,
		);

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
				const ffCaps = await probeVfxFfmpegCapabilities(ffmpegPath);
				if (!ffCaps.videoCodec) {
					throw new Error(ffCaps.reason ?? "未检测到可用的 H.264 视频编码器");
				}
				if (!ffCaps.multiClipBake) {
					throw new Error(ffCaps.reason ?? "FFmpeg 缺少多片段烘焙所需滤镜 (scale/pad/concat)");
				}
				if (anyAudio && !ffCaps.audioCodec) {
					throw new Error(ffCaps.reason ?? "未检测到可用的 AAC 音频编码器");
				}
				ffArgs.push(...buildH264EncodeArgs(ffCaps.videoCodec, "base-cut"));
				if (anyAudio && ffCaps.audioCodec) {
					ffArgs.push(...buildAacEncodeArgs(ffCaps.audioCodec));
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
			sourceMediaFingerprint,
			bakedAt: new Date().toISOString(),
			durationSec: finalProbe.durationSec || keptSegments.at(-1)?.virtualEndSec || 0,
			width: finalProbe.width,
			height: finalProbe.height,
			fps: finalProbe.fps,
			fpsRational: finalProbe.fpsRational,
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
		if (isNewSourceMedia) {
			// User swapped in a brand-new video: archive the previous video's chat session
			// into history, open a clean fresh chat, and clear the old active version so
			// old VFX never bleed onto the new video.
			syncActiveSession(persisted);
			persisted.activeSessionId = null;
			persisted.messages = [];
			persisted.conversationId = null;
			persisted.activeVersionId = null;
			await fs.rm(path.join(workspaceDir, "output", "scene.html"), { force: true }).catch(() => {
				// Best-effort cleanup of previous video's scene file (archived versions remain intact)
			});
		}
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
		adaptExisting?: boolean;
		instruction?: string;
		displayMessage?: string;
		annotations?: VfxFrameAnnotation[];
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
		const signal = abortController.signal;
		let draft: VfxDraft | undefined;
		let pendingState: PersistedVfxState | undefined;
		try {
			const workspaceDir = await this.ensureWorkspaceDirs(projectId);
			const baseCut = await this.prepareBaseCut(projectId, document, { sink });
			const persisted = await this.loadPersistedState(projectId);
			signal.throwIfAborted();
			await prepareVfxAssets(workspaceDir);
			await ensureMetalStageHelperFile({
				workspaceDir,
				ffmpegPath: resolveVfxFfmpeg(),
			}).catch((err) => {
				console.warn("[VFX] Failed to write input/metal-stage.mjs helper:", err);
			});
			// Start local loopback snapshot server so the AI can visually inspect
			// real composited frames of `output/scene.html` via `node input/snap.mjs`.
			try {
				this.snapshotServer.registerWorkspace(workspaceDir, {
					workspaceDir,
					width: baseCut.width,
					height: baseCut.height,
					durationSec: baseCut.durationSec,
					fps: baseCut.fps,
				});
				const snapInfo = await this.snapshotServer.ensureStarted();
				await ensureSnapHelperFile(workspaceDir, snapInfo.endpoint, snapInfo.token);
			} catch {
				// Non-fatal if loopback binding is unavailable
			}

			const effectiveModel =
				args.model?.trim() ||
				(engine === persisted.engine && persisted.model) ||
				(engine === "antigravity-cli" ? "gemini-4-neon-medium" : "");

			const available = persisted.versions.filter((v) => existsSync(v.filePath));
			const selected =
				available.find((v) => v.id === persisted.activeVersionId) ?? available.at(-1);
			const sameSource = Boolean(
				baseCut.sourceMediaFingerprint &&
					selected?.sourceMediaFingerprint === baseCut.sourceMediaFingerprint,
			);
			const currentScene =
				selected?.kind === "scene" &&
				(selected.editFingerprint === baseCut.editFingerprint || (args.adaptExisting && sameSource))
					? selected
					: undefined;
			if (args.adaptExisting && !currentScene) throw new Error("没有可适配的同源实时特效版本。");
			if (args.newConversation) {
				syncActiveSession(persisted);
				persisted.messages = [];
				persisted.activeSessionId = null;
			}
			const instruction = args.instruction ?? extractVfxFeedback({ role: "user", content: prompt });
			const intent = resolveVfxIntent({
				instruction,
				hasScene: Boolean(currentScene),
				hasHistory: persisted.messages.length > 0,
				hasAnnotations: Boolean(args.annotations?.length),
				adaptExisting: args.adaptExisting,
				newConversation: args.newConversation,
			});
			const parent = intent === "create" || intent === "remake" ? undefined : currentScene;
			// A branch starts from the selected archive, not the newest output or a failed attempt.
			const parentIndex = parent
				? persisted.messages.findIndex((m) => m.versionId === parent.id)
				: -1;
			const priorMessages =
				parentIndex < 0
					? []
					: persisted.messages
							.slice(0, parentIndex + 1)
							.map((m) => ({
								role: m.role,
								content: m.role === "user" ? extractVfxFeedback(m) : m.content,
							}))
							.filter((m) => m.content);
			persisted.conversationId = null;
			persisted.messages.push({
				id: randomUUID(),
				role: "user",
				content: args.displayMessage || prompt,
				instruction: args.adaptExisting ? "" : instruction,
				createdAt: new Date().toISOString(),
				engine,
				model: effectiveModel,
			});
			persisted.engine = engine;
			persisted.model = effectiveModel;
			syncActiveSession(persisted);
			await this.savePersistedState(projectId, persisted);
			pendingState = persisted;
			const versionNum =
				1 +
				persisted.versions.reduce(
					(highest, v) => Math.max(highest, Number(/^v(\d+)/.exec(v.label)?.[1]) || 0),
					0,
				);
			const versionId = `v${versionNum}-${Date.now().toString(36)}`;
			draft = new VfxDraft(workspaceDir, path.join(workspaceDir, "versions", versionId));
			await draft.begin(parent?.filePath);
			signal.throwIfAborted();
			// If the user placed visual annotations directly on video frames, render real
			// annotated JPG reference images (`work/annotations/`) with `#1/#2` boxes and
			// inject exact timestamps + pixel coordinates into the AI director prompt.
			let enrichedDirectorUserPrompt = prompt;
			if (args.annotations && args.annotations.length > 0) {
				let imagePathMap = new Map<string, string>();
				try {
					sink?.stage?.("running", "正在截取带红框编号的标注参考帧…");
					imagePathMap = await captureAnnotatedSceneFrames({
						sceneHtmlPath: parent?.filePath ?? null,
						baseCutPath: baseCut.filePath,
						outputDir: path.join(workspaceDir, "work", "annotations"),
						width: baseCut.width || 1920,
						height: baseCut.height || 1080,
						durationSec: baseCut.durationSec || 10,
						sourceFps: baseCut.fps,
						annotations: args.annotations,
					});
				} catch {
					// Proceed with exact coordinates & timestamps even if screenshot capture fails
				}
				const vidW = baseCut.width || 1920;
				const vidH = baseCut.height || 1080;
				const lines: string[] = [
					"",
					"## 用户在视频画面上直接框选/打点的修改标注（先用可用的图像查看工具核对截图中的橙红框编号，结合坐标和时间处理对应元素）：",
				];
				for (const ann of args.annotations) {
					const absImg = imagePathMap.get(ann.id);
					const relImg = absImg
						? path.relative(workspaceDir, absImg).replace(/\\/g, "/")
						: undefined;
					const px1 = Math.round(ann.x * vidW);
					const py1 = Math.round(ann.y * vidH);
					const locDesc =
						ann.kind === "point"
							? `坐标点 (${px1}, ${py1}) / 归一化 (${(ann.x * 100).toFixed(1)}%, ${(ann.y * 100).toFixed(1)}%)`
							: `框选区域 x=${px1}..${Math.round((ann.x + ann.w) * vidW)}, y=${py1}..${Math.round((ann.y + ann.h) * vidH)} (宽 ${Math.round(ann.w * vidW)}×高 ${Math.round(ann.h * vidH)}, 归一化 ${(ann.x * 100).toFixed(1)}%, ${(ann.y * 100).toFixed(1)}%, ${(ann.w * 100).toFixed(1)}%×${(ann.h * 100).toFixed(1)}%)`;
					lines.push(
						`- **标注 #${ann.index}** @ \`${ann.timeSec.toFixed(2)}s\` | ${locDesc}${relImg ? ` | 标注参考图: \`${relImg}\`` : ""}`,
						`  修改要求：${ann.note}`,
					);
				}
				enrichedDirectorUserPrompt = `${prompt}\n${lines.join("\n")}`;
			}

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

			const product = await produceVfxScene({
				direction: {
					workspaceDir,
					baseCut,
					intent,
					userPrompt: enrichedDirectorUserPrompt,
					freeformMode: args.freeformMode,
					recentHistory: priorMessages,
				},
				draft,
				annotationTimes: args.annotations?.map((a) => a.timeSec) ?? [],
				signal,
				status: (message) => sink?.stage?.("running", message),
				run: async (phase, directorPrompt, images) => {
					// Keep long briefs below Windows command-line limits.
					if (directorPrompt.length > 20000) {
						await fs.writeFile(
							path.join(workspaceDir, "work", "direction.md"),
							directorPrompt,
							"utf8",
						);
						directorPrompt =
							"请完整读取工作目录中的 work/direction.md 并按其中的本轮制作要求执行。";
					}
					const config = {
						prompt: directorPrompt,
						model: effectiveModel || undefined,
						reasoningEffort: args.reasoningEffort,
						executablePath: args.executablePath,
						signal,
						sink: { ...trackedSink, text: phase === "build" ? trackedSink.text : undefined },
					};
					const result =
						engine === "antigravity-cli"
							? await runAntigravityTurn({
									...config,
									cwd: workspaceDir,
									addDirs: [workspaceDir],
									dangerouslySkipPermissions: true,
									timeoutMs: 15 * 60 * 1000,
								})
							: await this.runCodexWorkspaceTurn({ ...config, workspaceDir, images });
					if (!result.ok) throw new Error(result.error || "AI 未完成本轮制作。");
					if ("conversationId" in result && typeof result.conversationId === "string")
						persisted.conversationId = result.conversationId;
					return result.text;
				},
			});
			signal.throwIfAborted();
			sink?.stage?.("archiving", "验收通过，正在保存场景与分镜…");
			const turnText = product.summary || "已完成制作，可立即预览。";
			const version: VfxPackagedVersion = {
				id: versionId,
				label: `v${versionNum}`,
				kind: "scene",
				filePath: product.scene,
				intent,
				parentVersionId: parent?.id,
				createdAt: new Date().toISOString(),
				prompt,
				summary: turnText.slice(0, 280),
				engine,
				model: effectiveModel || engine,
				editFingerprint: baseCut.editFingerprint,
				sourceMediaFingerprint: baseCut.sourceMediaFingerprint,
				conversationId: persisted.conversationId,
				durationSec: baseCut.durationSec,
				fileSizeBytes: product.bytes,
			};
			const next: PersistedVfxState = {
				...persisted,
				versions: [...persisted.versions, version],
				activeVersionId: versionId,
				sessions: [...persisted.sessions],
				messages: [
					...persisted.messages,
					{
						id: randomUUID(),
						role: "assistant",
						content: turnText,
						createdAt: new Date().toISOString(),
						engine,
						model: effectiveModel,
						thinking: thinkingAcc.trim() || undefined,
						toolCalls: toolCalls.length ? toolCalls : undefined,
						versionId,
						durationMs: Date.now() - startedAt,
					},
				],
			};
			syncActiveSession(next);
			await this.savePersistedState(projectId, next);
			pendingState = undefined;
			await draft.commit(product.hash);
			sink?.stage?.("done", `已生成 ${version.label}`);
			return {
				success: true,
				state: { ...(await this.getState(projectId, document)), running: false },
				version,
			};
		} catch (error) {
			let message = abortController.signal.aborted
				? "Cancelled by user"
				: error instanceof Error
					? error.message
					: String(error);
			try {
				await draft?.rollback();
			} catch (rollbackError) {
				message += " 工作目录恢复失败：" + String(rollbackError);
			}
			if (pendingState) {
				pendingState.messages.push({
					id: randomUUID(),
					role: "assistant",
					content: signal.aborted ? "已停止本次制作。" : "本次制作未完成。",
					error: signal.aborted ? undefined : message,
					createdAt: new Date().toISOString(),
					engine,
					model: pendingState.model,
					durationMs: Date.now() - startedAt,
				});
				syncActiveSession(pendingState);
				await this.savePersistedState(projectId, pendingState).catch((err) =>
					console.warn("[VFX] Failed to record unsuccessful turn", err),
				);
			}
			return {
				success: false,
				state: { ...(await this.getState(projectId, document)), running: false },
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
		images?: string[];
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
		// The reviewer receives exactly the frames captured by the host, in timeline
		// order. Never resolve attachment paths from model-authored JSON.
		if (args.images?.length) {
			for (const image of args.images) cliArgs.push("--image", image);
			cliArgs.push("--");
		}
		cliArgs.push(args.prompt);

		args.signal.throwIfAborted();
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
			const timer = setTimeout(() => stop("Codex 本阶段制作超时。"), 15 * 60 * 1000);
			const finish = (res: { ok: boolean; text: string; error?: string }) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				args.signal.removeEventListener("abort", onAbort);
				resolve(res);
			};

			let stopReason: string | undefined;
			const stop = (reason: string) => {
				if (stopReason || settled) return;
				stopReason = reason;
				child.kill("SIGTERM");
				// Await child termination before restoring the previous working copy.
				setTimeout(() => {
					if (!settled && child.exitCode === null && child.signalCode === null)
						child.kill("SIGKILL");
				}, 1200).unref();
			};
			const onAbort = () => stop("Cancelled by user");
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
				if (stopReason) {
					finish({ ok: false, text: "", error: stopReason });
				} else if (code === 0) {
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
		if (this.activeRuns.has(projectId)) throw new Error("请在制作完成后再删除历史版本。");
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
			const current = computeEditFingerprint(document);
			const version = [...target.messages]
				.reverse()
				.find(
					(m) =>
						m.versionId &&
						persisted.versions.some((v) => v.id === m.versionId && v.editFingerprint === current),
				);
			if (version?.versionId) persisted.activeVersionId = version.versionId;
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
		options?: { fpsPolicy?: VfxExportFpsPolicy },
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
				sourceFpsRational: persisted.baseCut.fpsRational,
				fpsPolicy: options?.fpsPolicy ?? "source",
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
