import path from "node:path";
import { isMatteCacheKey, type MatteCacheKey } from "./cacheKey";

/**
 * Where generated mattes live, and how a cache key becomes a path.
 *
 * Mattes are derived data, so they live under `userData` next to the other caches
 * (the STT model, the projects) rather than next to the recording: a recording
 * folder is the user's, may be read-only, and is what the non-destructive promise
 * says we never write to.
 */

export const MATTE_CACHE_DIR_NAME = "matte-cache";

export const MATTE_FILE_EXTENSION = ".mp4";

/** Suffix for an in-progress write. Mirrors `modelManager`'s `.partial` convention. */
export const MATTE_PARTIAL_SUFFIX = ".partial";

export function matteCacheDir(userDataDir: string): string {
	return path.join(userDataDir, MATTE_CACHE_DIR_NAME);
}

/**
 * Authoritative path of a cached matte.
 *
 * Throws on a key this module could not have produced. `matteKey` comes back out of
 * a document, which is untrusted input; refusing here is what keeps a hostile key
 * from being concatenated into a path that escapes the cache directory.
 */
export function matteFilePath(userDataDir: string, key: MatteCacheKey): string {
	assertMatteCacheKey(key);
	return path.join(matteCacheDir(userDataDir), `${key}${MATTE_FILE_EXTENSION}`);
}

/**
 * Path a generation writes to before it is complete.
 *
 * Generation writes here and renames onto {@link matteFilePath} only on success, so
 * an interrupted run (cancelled, crashed, machine slept) can never leave a
 * truncated file that a later cache hit would happily composite.
 */
export function mattePartialPath(userDataDir: string, key: MatteCacheKey): string {
	return `${matteFilePath(userDataDir, key)}${MATTE_PARTIAL_SUFFIX}`;
}

/**
 * True when `candidate` really is the cache file for `key`.
 *
 * The document persists an absolute `mattePath`, but that string is untrusted: it
 * may have been written by another machine, hand-edited, or point at a file that
 * has since been deleted or replaced. The service therefore never opens a
 * persisted path on its own authority — it re-derives the path from `matteKey` and
 * uses this to decide whether the persisted value is merely stale (fine, ignore it)
 * or actively pointing somewhere else (never open it).
 *
 * Comparison is on resolved, normalised paths and is case-sensitive on purpose:
 * `path.resolve` already collapses `..`, and a cache file is always addressed by
 * the exact key that produced it.
 */
export function mattePathMatchesKey(
	userDataDir: string,
	candidate: unknown,
	key: MatteCacheKey,
): boolean {
	if (typeof candidate !== "string" || candidate.length === 0) return false;
	if (!isMatteCacheKey(key)) return false;
	return path.resolve(candidate) === path.resolve(matteFilePath(userDataDir, key));
}

/**
 * True when `candidate` resolves to a location inside the matte cache directory.
 *
 * Used as a second, independent guard before any read/delete: even if a caller
 * bypassed {@link matteFilePath}, nothing outside the cache may be touched.
 */
export function isPathInsideMatteCache(userDataDir: string, candidate: string): boolean {
	const root = path.resolve(matteCacheDir(userDataDir));
	const resolved = path.resolve(candidate);
	if (resolved === root) return false;
	const relative = path.relative(root, resolved);
	// `path.relative` returns an absolute path (or one that climbs out with `..`)
	// whenever the target is not under the root — on Windows that also covers a
	// different drive letter.
	return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function assertMatteCacheKey(key: unknown): asserts key is MatteCacheKey {
	if (!isMatteCacheKey(key)) {
		throw new Error("Invalid matte cache key.");
	}
}
