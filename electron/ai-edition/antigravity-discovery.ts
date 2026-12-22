// Local Antigravity (`agy`) CLI binary discovery.
//
// GUI-launched Electron apps on macOS/Linux often inherit a minimal PATH that
// omits ~/.local/bin, Homebrew bins, or user toolchains. This module checks an
// explicit user override first, then env/PATH, then common installation folders.

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface AntigravityDiscoveryOptions {
	customPath?: string;
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
	homeDir?: string;
	checkExecutable?: (filePath: string) => Promise<boolean>;
}

async function defaultCheckExecutable(
	filePath: string,
	platform: NodeJS.Platform,
): Promise<boolean> {
	try {
		const stat = await fs.stat(filePath);
		if (!stat.isFile()) return false;
		if (platform === "win32") {
			await fs.access(filePath, fsConstants.F_OK);
			return true;
		}
		await fs.access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function binaryNamesFor(platform: NodeJS.Platform): string[] {
	return platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
}

function pushCandidatesFromDir(
	candidates: string[],
	seen: Set<string>,
	dir: string,
	names: string[],
): void {
	if (!dir) return;
	for (const name of names) {
		const full = path.join(dir, name);
		if (!seen.has(full)) {
			seen.add(full);
			candidates.push(full);
		}
	}
}

/**
 * Resolves the local `agy` (Antigravity CLI) binary path.
 * When `customPath` is provided, only that path is checked (no silent fallback)
 * so a typo surfaces clearly to the user.
 */
export async function findAntigravityBinary(
	options: AntigravityDiscoveryOptions = {},
): Promise<string | null> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const checkExecutable =
		options.checkExecutable ?? ((filePath: string) => defaultCheckExecutable(filePath, platform));

	const trimmedCustom = options.customPath?.trim();
	if (trimmedCustom) {
		const expanded =
			trimmedCustom.startsWith("~/") && homeDir
				? path.join(homeDir, trimmedCustom.slice(2))
				: trimmedCustom;
		return (await checkExecutable(expanded)) ? expanded : null;
	}

	const names = binaryNamesFor(platform);
	const candidates: string[] = [];
	const seen = new Set<string>();

	for (const envKey of ["AGY_PATH", "AGY_BIN", "ANTIGRAVITY_CLI_PATH"]) {
		const envVal = env[envKey]?.trim();
		if (envVal && !seen.has(envVal)) {
			seen.add(envVal);
			candidates.push(envVal);
		}
	}

	const pathSeparator = platform === "win32" ? ";" : ":";
	const pathEntries = (env.PATH ?? "")
		.split(pathSeparator)
		.map((entry) => entry.trim())
		.filter(Boolean);
	for (const dir of pathEntries) {
		pushCandidatesFromDir(candidates, seen, dir, names);
	}

	if (platform === "win32") {
		if (env.LOCALAPPDATA) {
			pushCandidatesFromDir(
				candidates,
				seen,
				path.join(env.LOCALAPPDATA, "Programs", "antigravity"),
				names,
			);
			pushCandidatesFromDir(candidates, seen, path.join(env.LOCALAPPDATA, "antigravity"), names);
		}
		if (homeDir) {
			pushCandidatesFromDir(candidates, seen, path.join(homeDir, ".local", "bin"), names);
		}
	} else {
		const staticDirs = [
			homeDir ? path.join(homeDir, ".local", "bin") : "",
			homeDir ? path.join(homeDir, ".antigravity", "bin") : "",
			"/opt/homebrew/bin",
			"/usr/local/bin",
			"/usr/bin",
		];
		for (const dir of staticDirs) {
			pushCandidatesFromDir(candidates, seen, dir, names);
		}
	}

	for (const candidate of candidates) {
		if (await checkExecutable(candidate)) {
			return candidate;
		}
	}
	return null;
}

/**
 * Builds the environment passed to a spawned `agy` child process, prepending
 * the binary's directory and standard macOS/Linux tool directories so tools
 * invoked by the agent (`ffmpeg`, `ffprobe`, `python3`, `node`) remain
 * reachable even when Electron is launched from Finder/Dock.
 */
export function buildAntigravitySpawnEnv(
	executablePath: string,
	baseEnv: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
	homeDir: string = os.homedir(),
): Record<string, string | undefined> {
	const binDir = path.dirname(executablePath);
	const sep = platform === "win32" ? ";" : ":";
	const currentPath = baseEnv.PATH ?? "";
	const existing = currentPath.split(sep).filter(Boolean);
	const extras =
		platform === "win32"
			? [binDir]
			: [
					binDir,
					homeDir ? path.join(homeDir, ".local", "bin") : "",
					"/opt/homebrew/bin",
					"/usr/local/bin",
				].filter(Boolean);

	const merged: string[] = [];
	const seen = new Set<string>();
	for (const dir of [...extras, ...existing]) {
		if (dir && !seen.has(dir)) {
			seen.add(dir);
			merged.push(dir);
		}
	}

	return {
		...baseEnv,
		PATH: merged.join(sep),
	};
}
