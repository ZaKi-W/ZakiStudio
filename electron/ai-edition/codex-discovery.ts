// Local Codex CLI binary discovery.
//
// GUI-launched Electron apps on macOS/Linux often inherit a minimal PATH that
// omits version-manager shims (nvm, fnm, volta, asdf, mise) or Homebrew bins.
// This module checks an explicit user override first, then env/PATH, then the
// standard toolchain directories — including every installed nvm/fnm Node
// version so a `codex` installed under a non-default Node version is still found.

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface CodexDiscoveryOptions {
	customPath?: string;
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
	homeDir?: string;
	checkExecutable?: (filePath: string) => Promise<boolean>;
	readDir?: (dirPath: string) => Promise<string[]>;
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

async function defaultReadDir(dirPath: string): Promise<string[]> {
	try {
		return await fs.readdir(dirPath);
	} catch {
		return [];
	}
}

/** Descending semver-ish sort so newer Node installations are preferred first. */
function compareVersionDesc(left: string, right: string): number {
	const parse = (value: string) =>
		value
			.replace(/^v/i, "")
			.split(".")
			.map((part) => Number.parseInt(part, 10) || 0);
	const a = parse(left);
	const b = parse(right);
	const len = Math.max(a.length, b.length);
	for (let i = 0; i < len; i += 1) {
		const diff = (b[i] ?? 0) - (a[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return right.localeCompare(left);
}

function binaryNamesFor(platform: NodeJS.Platform): string[] {
	return platform === "win32" ? ["codex.cmd", "codex.exe", "codex"] : ["codex"];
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
 * Resolves the local `codex` CLI binary path.
 * When `customPath` is provided, only that path is checked (no silent fallback)
 * so a typo surfaces clearly to the user.
 */
export async function findCodexBinary(options: CodexDiscoveryOptions = {}): Promise<string | null> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const checkExecutable =
		options.checkExecutable ?? ((filePath: string) => defaultCheckExecutable(filePath, platform));
	const readDir = options.readDir ?? defaultReadDir;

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

	for (const envKey of ["CODEX_PATH", "CODEX_BIN"]) {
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
		if (env.APPDATA) {
			pushCandidatesFromDir(candidates, seen, path.join(env.APPDATA, "npm"), names);
		}
		if (env.LOCALAPPDATA) {
			pushCandidatesFromDir(
				candidates,
				seen,
				path.join(env.LOCALAPPDATA, "Programs", "codex"),
				names,
			);
		}
		if (homeDir) {
			pushCandidatesFromDir(candidates, seen, path.join(homeDir, ".volta", "bin"), names);
			pushCandidatesFromDir(candidates, seen, path.join(homeDir, ".bun", "bin"), names);
			pushCandidatesFromDir(candidates, seen, path.join(homeDir, ".cargo", "bin"), names);
		}
	} else {
		const staticDirs = [
			// On macOS, ChatGPT.app / Codex.app ship the up-to-date official codex CLI
			// binary matching ~/.codex/models_cache.json, whereas old global npm/nvm
			// installs can lag behind and fail to parse newer model caches.
			...(platform === "darwin"
				? [
						"/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin",
						"/Applications/Codex.app/Contents/Resources/codex-cli/bin",
						homeDir
							? path.join(homeDir, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin")
							: "",
						homeDir
							? path.join(homeDir, "Applications/Codex.app/Contents/Resources/codex-cli/bin")
							: "",
					]
				: []),
			"/opt/homebrew/bin",
			"/usr/local/bin",
			homeDir ? path.join(homeDir, ".local", "bin") : "",
			homeDir ? path.join(homeDir, ".npm-global", "bin") : "",
			homeDir ? path.join(homeDir, ".volta", "bin") : "",
			homeDir ? path.join(homeDir, ".bun", "bin") : "",
			homeDir ? path.join(homeDir, ".cargo", "bin") : "",
			homeDir ? path.join(homeDir, ".asdf", "shims") : "",
			homeDir ? path.join(homeDir, ".mise", "shims") : "",
		];
		for (const dir of staticDirs) {
			pushCandidatesFromDir(candidates, seen, dir, names);
		}

		// Scan every nvm / fnm Node installation so a codex binary installed under
		// a non-default Node version is still discovered automatically.
		if (homeDir) {
			const nvmRoot = path.join(homeDir, ".nvm", "versions", "node");
			const nvmVersions = (await readDir(nvmRoot)).sort(compareVersionDesc);
			for (const ver of nvmVersions) {
				pushCandidatesFromDir(candidates, seen, path.join(nvmRoot, ver, "bin"), names);
			}

			const fnmRoot = path.join(homeDir, ".fnm", "node-versions");
			const fnmVersions = (await readDir(fnmRoot)).sort(compareVersionDesc);
			for (const ver of fnmVersions) {
				pushCandidatesFromDir(
					candidates,
					seen,
					path.join(fnmRoot, ver, "installation", "bin"),
					names,
				);
			}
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
 * Builds the environment passed to a spawned `codex` child process, prepending
 * the binary's own directory to PATH so `#!/usr/bin/env node` resolves to the
 * matching Node runtime even when Electron was launched from Finder/Dock.
 */
export function buildCodexSpawnEnv(
	executablePath: string,
	baseEnv: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
	const binDir = path.dirname(executablePath);
	const sep = platform === "win32" ? ";" : ":";
	const currentPath = baseEnv.PATH ?? "";
	const segments = currentPath.split(sep).filter(Boolean);
	const nextPath = segments.includes(binDir) ? currentPath : [binDir, ...segments].join(sep);
	return {
		...baseEnv,
		PATH: nextPath,
	};
}
